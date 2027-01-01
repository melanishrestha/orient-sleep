/**
 * The product agent's verdict on one scope: what is working, what is not, what is still open, what to do next.
 * `buildFindings` decides everything by rule. Claude only rewords the resulting sentences, and any rewording
 * that says something the findings do not is thrown away for the rule-based sentence.
 */
import type {
  AdAttributionRow,
  OnboardingComparison,
  OnboardingShare,
  Scope,
  TeamVerdictResponse,
  VerdictAction,
  VerdictActionKey,
  VerdictCaveatKey,
  VerdictClaimKey,
  VerdictEvidence,
  VerdictItem,
  VerdictList,
  VerdictOverall,
  VerdictPending,
  VerdictStat,
  VerdictTopic,
  VerdictUnit,
} from "../../web/src/api/types";
import {
  askClaudeForJson,
  channelLabel,
  cleanModelText,
  containsEmailMarker,
  type IntegrationSecrets,
  isAiLive,
  logFallback,
} from "./integrations";
import { MIN_SAMPLE as MIN_GROUP, type PublishedReport as TeamReport } from "./rates";

const OFFER_DAYS = 7;
const LEVEL = 0.05;
const STRONG_LEVEL = 0.001;
const MAX_PER_LIST = 5;
const MAX_NEXT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const CAVEATS: Readonly<Record<VerdictCaveatKey, string>> = {
  association: "These go together. That does not show one leads to the other.",
  random_group: "Discounts here were given at random, so this is a fair test of price.",
  plain_count: "A plain count of people.",
  early_sign: "An early sign that could still be luck.",
  no_clear_answer: "Enough people to look, but no clear answer yet.",
  not_enough_people: `Each group needs at least ${MIN_GROUP} people first.`,
  split_not_fair: "On hold until the split between groups is confirmed as fair.",
};

const QUESTION_NAMES: ReadonlyArray<[prefix: string, name: string]> = [
  ["q1", "Q1 (sleep pattern)"],
  ["q2", "Q2 (follow-up)"],
  ["q3", "Q3 (bed partner)"],
  ["q4", "Q4 (how often)"],
  ["q5", "Q5 (already tried)"],
  ["q6", "Q6 (what holds you back)"],
  ["q7", "Q7 (timing)"],
];
const questionName = (key: string): string => QUESTION_NAMES.find(([prefix]) => key.startsWith(prefix))?.[1] ?? "one question";

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

const count = (n: number): string => Math.round(n).toLocaleString("en-US");
const dollars = (cents: number): string => `$${(Math.abs(cents) / 100).toFixed(2)}`;
const percent = (value: number): string => `${value.toFixed(value < 10 ? 1 : 0)}%`;

/** A size in words. The sentence around it says which way it goes. */
function sized(value: number, unit: VerdictUnit): string {
  const size = Math.abs(value);
  if (unit === "share") return percent(size * 100);
  if (unit === "percent") return percent(size);
  if (unit === "pp") return `${size.toFixed(size < 1 ? 1 : 0)} points`;
  return dollars(value);
}

/** The exact figure with its sign, for the statistics view. */
function exactText(value: number, unit: VerdictUnit): string {
  const size = Math.abs(value);
  const text = unit === "share" ? `${(size * 100).toFixed(1)}%` : unit === "percent" ? `${size.toFixed(1)}%` : unit === "pp" ? `${size.toFixed(1)} points` : dollars(value);
  return `${value < 0 ? "-" : ""}${text}`;
}

/** Two-sided p-value of a z-score (Abramowitz and Stegun 7.1.26). */
function pOf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return Math.min(1, poly * Math.exp(-x * x));
}

/** Benjamini-Hochberg, the same correction the engine uses. */
function adjust(pValues: number[]): number[] {
  const order = pValues.map((p, i) => [p, i] as const).sort((a, b) => b[0] - a[0]);
  const out = pValues.slice();
  let floor = 1;
  order.forEach(([p, i], k) => {
    floor = Math.min(floor, (p * pValues.length) / (pValues.length - k));
    out[i] = floor;
  });
  return out;
}

interface Gap {
  value: number;
  low: number;
  high: number;
  z: number;
  p: number;
}

function gap(value: number, variance: number): Gap {
  const se = Math.sqrt(variance);
  const z = se > 0 ? value / se : 0;
  return { value, low: value - 1.96 * se, high: value + 1.96 * se, z, p: pOf(z) };
}

/**
 * Average money per person and the variance of that average, from sales by margin. One extra sale at the best
 * margin and one extra non-sale go into the variance only, so a group with no sales is never treated as certain.
 */
function money(sales: Array<{ margin: number; orders: number }>, n: number): { mean: number; variance: number } {
  const best = Math.max(0, ...sales.map((s) => s.margin));
  const sum = sales.reduce((t, s) => t + s.margin * s.orders, 0);
  const squares = sales.reduce((t, s) => t + s.margin ** 2 * s.orders, best ** 2) / (n + 2);
  return { mean: sum / n, variance: (squares - ((sum + best) / (n + 2)) ** 2) / n };
}

/** Difference of two buy rates in points: Newcombe's range from the engine's own per-group ranges. */
function rateGap(a: Rate, b: Rate): Gap {
  const value = a.rate - b.rate;
  const pooled = (a.count + b.count) / (a.n + b.n);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.n + 1 / b.n));
  const z = se > 0 ? value / se : 0;
  return {
    value: value * 100,
    low: (value - Math.hypot(a.rate - a.low, b.high - b.rate)) * 100,
    high: (value + Math.hypot(a.high - a.rate, b.rate - b.low)) * 100,
    z,
    p: pOf(z),
  };
}

interface Rate {
  n: number;
  count: number;
  rate: number;
  low: number;
  high: number;
}

/** More people needed to settle a gap of today's size (80% power), or null when the gap is close to zero. */
const toSettle = (n: number, z: number): number | null =>
  Math.abs(z) < 0.5 ? null : Math.max(1, Math.ceil(n * ((1.96 + 0.8416) ** 2 / z ** 2 - 1)));

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

type Group = VerdictStat["groups"][number];
type Question = VerdictPending["questions"][number];

/** One claim. `say` takes the subject's name so Claude can be shown a token instead of a public link tag. */
interface Finding {
  id: string;
  topic: VerdictTopic;
  claim_key: VerdictClaimKey;
  subject: string;
  list: VerdictList;
  /** Order within a list, smallest first. */
  rank: number;
  value: number | null;
  unit: VerdictUnit | null;
  low: number | null;
  high: number | null;
  n: number;
  evidence: VerdictEvidence;
  basis: string;
  caveat: VerdictCaveatKey;
  say: (name: string) => string;
  /** The subject came from a link tag anyone can type. */
  tagged?: boolean;
  method: string;
  groups: Group[];
  p?: number | null;
  q?: number | null;
}

interface Action {
  key: VerdictActionKey;
  why: Finding;
  say: (name: string) => string;
  effect?: boolean;
}

interface Verdict {
  scope: Scope;
  generated_at: number;
  overall: VerdictOverall;
  rule: { key: string; text: string };
  headline: string;
  shown: Finding[];
  hidden: Finding[];
  actions: Action[];
  pending: VerdictPending;
}

/** Under 20 people a group shows its counts but no rate or average, here as everywhere on the dashboard. */
const group = (label: string, n: number | null, rest: Partial<Group> = {}): Group => ({
  label, n, count: null, rate: null, rate_low: null, rate_high: null, mean_cents: null, ...rest,
  ...(n === null || n < MIN_GROUP ? { rate: null, rate_low: null, rate_high: null, mean_cents: null } : {}),
});
const shareGroup = (label: string, s: OnboardingShare): Group =>
  group(label, s.n, { count: s.count, rate: s.rate, rate_low: s.ci_low, rate_high: s.ci_high });

/**
 * Turns a checked comparison into a list and an evidence level. `good` says whether a positive gap is good news.
 * The adjusted p-value and the 95% range must agree before anything counts as decided.
 */
function judge(g: Gap, q: number, good = true): { list: VerdictList; evidence: VerdictEvidence; caveat: VerdictCaveatKey | null } {
  const clear = g.low > 0 || g.high < 0;
  if (clear && q <= LEVEL) return { list: g.value > 0 === good ? "working" : "not_working", evidence: "likely", caveat: null };
  return clear
    ? { list: "uncertain", evidence: "suggestive", caveat: "early_sign" }
    : { list: "uncertain", evidence: "none", caveat: "no_clear_answer" };
}

const NOTHING = { value: null, unit: null, low: null, high: null } as const;

function pricingFindings(rep: TeamReport, questions: Question[]): Finding[] {
  const out: Finding[] = [];
  const { arm_split, random_price_split } = rep.srm;
  const { bandit, random_holdout: random, price_tiers: tiers } = rep.bandit_comparison;

  const failed = [
    arm_split.status === "failed" ? "The split between smart pricing and random discounts" : "",
    random_price_split.status === "failed" ? "The split between the random discounts" : "",
  ].filter(Boolean);
  const passed = arm_split.status === "passed" && random_price_split.status === "passed";
  const offers = arm_split.total_n ?? arm_split.observed.reduce((a, b) => a + b, 0);
  const splitP = Math.min(arm_split.p_value, random_price_split.p_value);
  out.push({
    id: "split_check", topic: "data_quality", claim_key: "split_check", subject: "Split between groups",
    list: failed.length ? "not_working" : passed ? "working" : "uncertain",
    rank: failed.length ? 0 : 80,
    ...NOTHING, n: offers,
    evidence: failed.length ? (splitP <= STRONG_LEVEL ? "strong" : "likely") : passed ? "likely" : "none",
    basis: "srm", caveat: failed.length ? "split_not_fair" : passed ? "plain_count" : "not_enough_people",
    say: () =>
      failed.length
        ? `${failed[0]} is uneven, so no pricing result can be trusted.`
        : passed
          ? "The split between smart pricing and random discounts looks fair."
          : "Too few offers so far to check that the split is fair.",
    method: "Chi-square test of the 30/70 split and of the three random discounts. Fails below p = 0.01.",
    groups: [
      ...["Random discount", "Smart pricing"].map((label, i) => group(label, arm_split.observed[i] ?? 0)),
      ...["Random: $3 off", "Random: $6 off", "Random: $10 off"].map((label, i) => group(label, random_price_split.observed[i] ?? 0)),
    ],
    p: offers > 0 ? splitP : null,
  });
  if (!passed && !failed.length) {
    const need = (total: number, min: number) => Math.max(0, min - total);
    const random_n = random_price_split.total_n ?? random_price_split.observed.reduce((a, b) => a + b, 0);
    const more = Math.max(need(offers, arm_split.min_n ?? MIN_GROUP), need(random_n, random_price_split.min_n ?? MIN_GROUP));
    questions.push({
      claim_key: "split_check", subject: "Split between groups", more_people: more, who: "people_with_offers", basis: "minimum",
      expected_on: null, sentence: `Checking the split needs at least ${count(more)} more ${more === 1 ? "person" : "people"} with offers.`,
    });
  }

  const sales = (key: "random_orders_7d" | "bandit_orders_7d") =>
    tiers.map((t) => ({ margin: t.margin_per_order_cents, orders: t[key] }));
  const small = tiers.find((t) => t.discount_cents === 300);
  const big = tiers.find((t) => t.discount_cents === 1000);
  const armsReady = bandit.mature_offers >= MIN_GROUP && random.mature_offers >= MIN_GROUP;
  const tiersReady = !!small && !!big && small.random_mature_offers >= MIN_GROUP && big.random_mature_offers >= MIN_GROUP;

  const lift = armsReady
    ? (() => {
        const a = money(sales("bandit_orders_7d"), bandit.mature_offers);
        const b = money(sales("random_orders_7d"), random.mature_offers);
        return gap(a.mean - b.mean, a.variance + b.variance);
      })()
    : null;
  const tierRate = (t: typeof small): Rate | null => {
    if (!t || t.random_mature_offers < MIN_GROUP || t.deconfounded_conv_rate === null || t.ci_low === null || t.ci_high === null) return null;
    return { n: t.random_mature_offers, count: t.random_orders_7d, rate: t.deconfounded_conv_rate, low: t.ci_low, high: t.ci_high };
  };
  const [bigRate, smallRate] = [tierRate(big), tierRate(small)];
  const sold = bigRate && smallRate ? rateGap(bigRate, smallRate) : null;
  const earned = tiersReady
    ? (() => {
        const one = (t: typeof small) =>
          money([{ margin: t.margin_per_order_cents, orders: t.random_orders_7d }], t.random_mature_offers);
        const [a, b] = [one(big), one(small)];
        return gap(a.mean - b.mean, a.variance + b.variance);
      })()
    : null;
  // The three pricing checks are corrected as one family.
  const checks = [lift, sold, earned].filter((g): g is Gap => g !== null);
  const adjusted = adjust(checks.map((g) => g.p));
  const qOf = (g: Gap): number => adjusted[checks.indexOf(g)] ?? 1;

  const claim = (
    base: Pick<Finding, "id" | "claim_key" | "subject" | "rank" | "n" | "basis" | "method" | "groups"> & { caveat: "association" | "random_group"; unit: VerdictUnit },
    g: Gap | null,
    say: { up: (size: string) => string; down: (size: string) => string; early: string; open: string; few: string; hold: string }
  ): void => {
    const { unit, ...rest } = base;
    const common = { ...rest, topic: "pricing" as const, p: g?.p ?? null, q: g ? qOf(g) : null };
    // Under an unfair or unchecked split the numbers mean nothing, so none is carried forward.
    if (!g || !passed) {
      const text = g ? say.hold : say.few;
      out.push({ ...common, ...NOTHING, list: "uncertain", evidence: "none", caveat: g ? "split_not_fair" : "not_enough_people", say: () => text });
      return;
    }
    const call = judge(g, qOf(g));
    const size = sized(g.value, unit);
    const text = call.evidence === "likely" ? (g.value > 0 ? say.up(size) : say.down(size)) : call.evidence === "suggestive" ? say.early : say.open;
    out.push({
      ...common, value: g.value, unit, low: g.low, high: g.high, list: call.list, evidence: call.evidence,
      caveat: call.caveat ?? base.caveat, say: () => text,
    });
  };

  const armGroup = (label: string, arm: typeof bandit) =>
    group(label, arm.mature_offers, {
      count: arm.orders_7d, rate: arm.conv_rate_7d, rate_low: arm.conv_ci_low, rate_high: arm.conv_ci_high,
      mean_cents: arm.net_contribution_per_claimant_cents,
    });
  claim(
    {
      id: "smart_pricing_vs_random", claim_key: "smart_pricing_vs_random", subject: "Smart pricing", rank: 10,
      n: bandit.mature_offers + random.mature_offers, basis: "bandit_comparison", caveat: "association", unit: "cents_per_offer",
      method: "Difference in money kept per 7-day-old offer. Normal 95% range from sales at each price.",
      groups: [armGroup("Smart pricing", bandit), armGroup("Random discount", random)],
    },
    lift,
    {
      up: (size) => `Smart pricing earns ${size} more per offer than random discounts.`,
      down: (size) => `Smart pricing earns ${size} less per offer than random discounts.`,
      early: `Smart pricing looks ${lift && lift.value > 0 ? "ahead of" : "behind"} random discounts, but it is too early to be sure.`,
      open: "We cannot tell yet if smart pricing earns more than random discounts.",
      few: "Too few offers are old enough to judge smart pricing yet.",
      hold: "Smart pricing cannot be judged yet: the split is not confirmed as fair.",
    }
  );
  const tierGroups = tiers.map((t) =>
    group(`Random: $${t.discount_cents / 100} off`, t.random_mature_offers, {
      count: t.random_orders_7d, rate: t.deconfounded_conv_rate, rate_low: t.ci_low, rate_high: t.ci_high,
      mean_cents: t.expected_net_contribution_cents,
    })
  );
  const tierBase = {
    subject: "$10 off vs $3 off", n: (small?.random_mature_offers ?? 0) + (big?.random_mature_offers ?? 0),
    basis: "bandit_comparison.price_tiers", caveat: "random_group" as const, groups: tierGroups,
  };
  claim(
    {
      ...tierBase, id: "big_discount_sales", claim_key: "big_discount_sales", rank: 60, unit: "pp",
      method: "Difference in 7-day buy rate, random group only. Two-sample z-test, Newcombe 95% range.",
    },
    sold,
    {
      up: (size) => `In a fair random test, $10 off raises buying by ${size} over $3 off.`,
      down: (size) => `In a fair random test, $10 off sells ${size} less than $3 off.`,
      early: `$10 off looks to sell ${sold && sold.value > 0 ? "more" : "less"} than $3 off, but it is too early to be sure.`,
      open: "We cannot tell yet if $10 off sells more than $3 off.",
      few: "Too few random discounts are old enough to compare yet.",
      hold: "Discount sizes cannot be compared yet: the split is not confirmed as fair.",
    }
  );
  if (earned) {
    claim(
      {
        ...tierBase, id: "big_discount_earnings", claim_key: "big_discount_earnings", rank: 40, unit: "cents_per_offer",
        method: "Difference in money kept per 7-day-old offer, random group only. Normal 95% range.",
      },
      earned,
      {
        up: (size) => `$10 off earns ${size} more per offer than $3 off.`,
        down: (size) => `$10 off earns ${size} less per offer than $3 off.`,
        early: `$10 off looks to earn ${earned.value > 0 ? "more" : "less"} than $3 off, but it is too early to be sure.`,
        open: "We cannot tell yet if $10 off or $3 off earns more.",
        few: "",
        hold: "It is not clear yet which discount earns more: the split is not confirmed as fair.",
      }
    );
  }

  const ask = (key: VerdictClaimKey, subject: string, who: Question["who"], groups: number[], g: Gap | null) => {
    const missing = groups.reduce((sum, n) => sum + Math.max(0, MIN_GROUP - n), 0);
    const more_people = missing || (g ? toSettle(groups.reduce((a, b) => a + b, 0), g.z) : null);
    const people = `${count(more_people ?? 0)} more ${more_people === 1 ? "person" : "people"}`;
    questions.push({
      claim_key: key, subject, more_people, who, basis: missing ? "minimum" : "current_gap", expected_on: null,
      sentence: missing
        ? `${subject} needs at least ${count(missing)} more ${missing === 1 ? "offer" : "offers"} to turn ${OFFER_DAYS} days old.`
        : more_people === null
          ? `${subject}: the gap is too small to say how many people would settle it.`
          : `${subject} needs about ${people} with offers if the gap stays the same.`,
    });
  };
  const undecided = (key: VerdictClaimKey) => out.some((f) => f.claim_key === key && f.list === "uncertain");
  if (!failed.length) {
    if (undecided("smart_pricing_vs_random")) ask("smart_pricing_vs_random", "Smart pricing", "people_with_offers", [bandit.mature_offers, random.mature_offers], lift);
    if (undecided("big_discount_sales")) ask("big_discount_sales", "Comparing $10 off with $3 off", "random_discount_group", [small?.random_mature_offers ?? 0, big?.random_mature_offers ?? 0], sold);
  }

  // Which people a bigger discount works for. Random group only; the engine corrects across all answers.
  const trusted = passed && rep.proof.randomization === "passed";
  const wants = rep.proof.discount_response
    .filter((row) => row.status === "ready" && row.n >= 3 * MIN_GROUP && rep.proof.min_sample >= MIN_GROUP)
    .flatMap((row) => (row.result?.need === "needs_discount" ? [{ ...row, result: row.result }] : []))
    .sort((a, b) => b.result.uplift_pp - a.result.uplift_pp);
  wants.forEach((row, i) => {
    const r = row.result;
    const answer = answerName(row.subject);
    out.push({
      id: `needs_big_discount:${row.question_key}:${row.answer_index}`, topic: "pricing", claim_key: "needs_big_discount",
      subject: answer, rank: i === 0 ? 30 : 75 + i, n: row.n, basis: "proof.discount_response",
      ...(trusted
        ? { list: "working", evidence: "likely", caveat: "random_group", value: r.uplift_pp, unit: "pp", low: r.ci_low_pp, high: r.ci_high_pp }
        : { ...NOTHING, list: "uncertain", evidence: "none", caveat: "split_not_fair" }),
      say: () =>
        trusted
          ? `For people who answer "${answer}", $10 off raises buying by ${sized(r.uplift_pp, "pp")} over $3 off.`
          : `It is not clear yet who needs a bigger discount: the split is not confirmed as fair.`,
      method: "Difference in 7-day buy rate between $10 and $3 off within this answer, random group only.",
      // The proof gate checks every price, but only reports the combined count.
      groups: [group(`Answered "${answer}", random group`, row.n)],
      q: r.q_value,
    });
  });
  for (const f of trusted ? rep.proof.findings : []) {
    if (f.kind !== "group_pricing_gain") continue;
    out.push({
      ...NOTHING, id: `group_pricing_gain:${f.subject}`, topic: "pricing", claim_key: "group_pricing_gain", subject: questionName(f.subject),
      list: "uncertain", rank: 70, n: f.n, evidence: "suggestive", basis: "proof.group_pricing", caveat: "early_sign",
      say: (name) => `Setting the discount by ${name} may earn more, but it is an early sign.`,
      method: "Best discount per answer against one discount for all, scored on held-back people.", groups: [group("Random discount", f.n)],
    });
  }
  return out;
}

/** "Q7 This week" as "This week". */
const answerName = (subject: string): string => subject.replace(/^Q\d\s+/, "");

function quizFindings(rep: TeamReport, questions: Question[]): Finding[] {
  const out: Finding[] = [];
  const { proof, onboarding: ob } = rep;
  const trusted = proof.randomization === "passed";

  const otherAnswers = (a: (typeof proof.answers)[number]) => proof.answers.reduce((n, o) =>
    n + (o !== a && o.question_key === a.question_key && o.branch_key === a.branch_key ? o.n : 0), 0);
  const standouts = proof.answers
    .filter((a) => a.status === "ready" && a.n >= MIN_GROUP && otherAnswers(a) >= MIN_GROUP)
    .flatMap((a) => (a.result && ["proven", "likely", "could_be_luck"].includes(a.result.verdict) ? [{ ...a, row: a, result: a.result }] : []))
    .map((a) => {
      const steady = a.result.stability.label !== "not_stable_yet";
      const decided = trusted && steady && a.result.verdict !== "could_be_luck";
      return { ...a, decided };
    })
    .sort((a, b) => Number(b.result.verdict === "proven") - Number(a.result.verdict === "proven") || b.result.lift_pp - a.result.lift_pp);
  let [seen, open] = [0, 0];
  for (const a of standouts) {
    const r = a.result;
    const answer = answerName(a.subject);
    const more = r.lift_pp > 0;
    out.push({
      id: `answer_predicts_buying:${a.question_key}:${a.answer_index}`, topic: "quiz", claim_key: "answer_predicts_buying", subject: answer,
      list: a.decided ? "working" : "uncertain", rank: a.decided ? [20, 70][seen++] ?? 75 : 30 + 5 * open++,
      value: r.lift_pp, unit: "pp", low: r.ci_low_pp, high: r.ci_high_pp, n: a.n,
      evidence: !a.decided ? "suggestive" : r.verdict === "proven" ? "strong" : "likely",
      basis: "proof.answers", caveat: a.decided ? "association" : trusted ? "early_sign" : "split_not_fair",
      say: () =>
        a.decided
          ? `People who answer "${answer}" buy ${sized(r.lift_pp, "pp")} ${more ? "more" : "less"} often than other people.`
          : `People who answer "${answer}" look ${more ? "more" : "less"} likely to buy, but it is too early to be sure.`,
      method: "7-day buy rate for this answer against the other answers, random group only, balanced by discount.",
      groups: [group(`Answered "${answer}"`, a.n), group("Gave another answer", otherAnswers(a.row))],
      p: r.p_value, q: r.q_value,
    });
  }

  const clock = proof.clock.result;
  const allAnswers = "All quiz answers";
  if (!clock) {
    out.push({
      ...NOTHING, id: "answer_check_progress", topic: "proof", claim_key: "answer_check_progress", subject: allAnswers, list: "uncertain", rank: 50,
      n: proof.clock.n, evidence: "none", basis: "proof.clock", caveat: "not_enough_people",
      say: () => "Too few people so far to see which quiz answers go with buying.",
      method: "Planned check of every answer, random group only.", groups: [group("Random discount", proof.clock.n)],
    });
    questions.push({
      claim_key: "answer_check_progress", subject: allAnswers, more_people: proof.clock.more_needed, who: "random_discount_group", basis: "minimum",
      expected_on: null, sentence: `A first look at quiz answers needs at least ${count(proof.clock.more_needed)} more random discounts to turn ${OFFER_DAYS} days old.`,
    });
  } else if (clock.answers_settled < clock.answers_total) {
    // Same span as the clock: the four Q2 follow-ups are left out because each reaches only a few people.
    const more = Math.max(0, ...proof.answers.filter((a) => !a.question_key.startsWith("q2_")).map((a) => a.result?.more_people ?? a.more_needed));
    const on = clock.expected_at?.slice(0, 10) ?? null;
    out.push({
      id: "answer_check_progress", topic: "proof", claim_key: "answer_check_progress", subject: allAnswers, list: "uncertain", rank: 50,
      value: clock.percent, unit: "percent", low: null, high: null, n: proof.clock.n, evidence: "none", basis: "proof.clock", caveat: "no_clear_answer",
      say: () => `The full check of quiz answers is ${sized(clock.percent, "percent")} done, so some are still open.`,
      method: `Share of the people needed to find a ${clock.planned_effect_pp} point gap for every answer.`,
      groups: [group("Random discount", proof.clock.n)],
    });
    questions.push({
      claim_key: "answer_check_progress", subject: allAnswers, more_people: more, who: "random_discount_group", basis: "planned", expected_on: on,
      sentence: `Finishing the check of quiz answers needs about ${count(more)} more people in the random group.`,
    });
  }
  for (const f of trusted ? proof.findings : []) {
    if (f.kind !== "question_to_cut") continue;
    out.push({
      ...NOTHING, id: `question_adds_little:${f.subject}`, topic: "quiz", claim_key: "question_adds_little", subject: questionName(f.subject),
      list: "uncertain", rank: 65, n: f.n, evidence: "suggestive", basis: "proof.questions", caveat: "early_sign",
      say: (name) => `${name} may say little about who buys, but it is an early sign.`,
      method: "Loss of prediction when the question is left out, on held-back people.", groups: [group("Random discount", f.n)],
    });
  }

  const behaviour = ob.findings.find((f) => f.kind === "behaviour_signal");
  const segment = behaviour?.segment_key ?? "";
  const test = behaviourTest(rep, segment, behaviour?.subject_key ?? "");
  if (behaviour?.detected && behaviour.value !== null && test && Math.min(test.group.n, test.reference.n) >= MIN_GROUP) {
    const value = behaviour.value;
    const what = segment.startsWith("slow_quiz") ? "the quiz" : questionName(behaviour.subject_key ?? "");
    const who = segment.startsWith("changed") ? "change their answer to" : "take longest on";
    out.push({
      id: "behaviour_signal", topic: "quiz", claim_key: "behaviour_signal", subject: what, list: "uncertain", rank: 90,
      value, unit: "pp", low: behaviour.ci_low, high: behaviour.ci_high, n: behaviour.n, evidence: "suggestive", basis: "onboarding.findings",
      // Looked at across many overlapping groups, so it stays an early sign until a follow-up confirms it.
      caveat: "early_sign",
      say: (name) => `People who ${who} ${name} ${segment.endsWith("_buy") ? "buy" : "claim an offer"} ${sized(value, "pp")} ${value > 0 ? "more" : "less"} often so far, but it is an early sign.`,
      method: "Difference in rates between behaviour groups, corrected across all behaviour checks.",
      groups: [shareGroup("Showed it", test.group), shareGroup("Did not", test.reference)], q: test.q_value,
    });
  }
  return out;
}

function behaviourTest(rep: TeamReport, segment: string, key: string): OnboardingComparison | undefined {
  const { hesitation, second_thoughts, pace } = rep.onboarding;
  const slow = hesitation.find((h) => h.question.question_key === key);
  const changed = second_thoughts.questions.find((s) => s.question.question_key === key);
  const tests: Record<string, OnboardingComparison | undefined> = {
    slow_answer_claim: slow?.claim_slow_vs_fast,
    slow_answer_buy: slow?.buy_slow_vs_fast,
    changed_answer_claim: changed?.claim_changed_vs_kept,
    changed_answer_buy: changed?.buy_changed_vs_kept,
    slow_quiz_claim: pace.claim_slow_vs_fast,
    slow_quiz_buy: pace.buy_slow_vs_fast,
  };
  return tests[segment];
}

function funnelFindings(rep: TeamReport, questions: Question[]): Finding[] {
  const out: Finding[] = [];
  const { onboarding: ob, proof } = rep;
  const none: OnboardingShare = { count: 0, n: 0, status: "pending", rate: null, ci_low: null, ci_high: null };

  /** One step of the way to buying: does the 95% range say most people take it, or most do not? */
  const step = (key: VerdictClaimKey, subject: string, share: OnboardingShare, basis: string, rank: number, say: { yes: string; no: string; open: string; few: string }) => {
    const ready = share.n >= MIN_GROUP && share.rate !== null && share.ci_low !== null && share.ci_high !== null;
    const rate = share.rate ?? 0;
    const p = ready ? pOf((rate - 0.5) / Math.sqrt(0.25 / share.n)) : null;
    const most = ready && share.ci_low! > 0.5;
    const few = ready && share.ci_high! < 0.5;
    const text = !ready ? say.few : most ? `${say.yes}: ${sized(rate, "share")}.` : few ? `${say.no}: ${sized(rate, "share")} do.` : say.open;
    out.push({
      id: key, topic: "funnel", claim_key: key, subject, list: most ? "working" : few ? "not_working" : "uncertain", rank,
      ...(ready ? { value: rate, unit: "share", low: share.ci_low, high: share.ci_high } : NOTHING), n: share.n,
      evidence: !most && !few ? "none" : p !== null && p <= STRONG_LEVEL ? "strong" : "likely",
      basis, caveat: ready ? (most || few ? "plain_count" : "no_clear_answer") : "not_enough_people", say: () => text,
      method: "Share of people who moved on, Wilson 95% range, against half.", groups: [shareGroup(subject, share)], p,
    });
  };
  const started = ob.survival.find((s) => s.branch_key === "all")?.points.find((p) => p.key === "finished")?.still_in ?? none;
  const moved = (key: string) => ob.gaps.find((g) => g.key === key)?.moved_on ?? none;
  step("quiz_finished", "Finishing the quiz", started, "onboarding.survival", 40, {
    yes: "Most people who start the quiz finish it", no: "Most people who start the quiz do not finish it",
    open: "It is not clear yet if most people finish the quiz.", few: "Too few people so far to judge how the quiz is going.",
  });
  // Later steps only appear once someone has got that far, so an empty page stays short.
  const later: Array<[VerdictClaimKey, string, string, Parameters<typeof step>[5]]> = [
    ["offer_claimed", "Claiming an offer", "quiz_to_claim", {
      yes: "Most people who finish the quiz claim an offer", no: "Most people who finish the quiz do not claim an offer",
      open: "It is not clear yet if most people claim an offer.", few: "Too few people so far to judge how many claim an offer.",
    }],
    ["checkout_reached", "Reaching checkout", "claim_to_checkout", {
      yes: "Most people with an offer reach checkout", no: "Most people with an offer do not reach checkout",
      open: "It is not clear yet if most people reach checkout.", few: "Too few people so far to judge how many reach checkout.",
    }],
    ["checkout_paid", "Paying at checkout", "checkout_to_paid", {
      yes: "Most people who reach checkout pay", no: "Most people who reach checkout do not pay",
      open: "It is not clear yet if most people at checkout pay.", few: "Too few people so far to judge how many pay at checkout.",
    }],
  ];
  later.forEach(([key, subject, gapKey, say], i) => {
    const share = moved(gapKey);
    if (share.n > 0) step(key, subject, share, "onboarding.gaps", key === "checkout_reached" ? 30 : 85 + i, say);
  });
  if (started.n < MIN_GROUP) {
    const more = MIN_GROUP - started.n;
    questions.push({
      claim_key: "quiz_finished", subject: "Finishing the quiz", more_people: more, who: "quiz_starters", basis: "minimum", expected_on: null,
      sentence: `Judging the quiz needs at least ${count(more)} more ${more === 1 ? "person" : "people"} to start it.`,
    });
  }

  // The question that loses the most people, if it loses more than the other questions do.
  const leak = ob.findings.find((f) => f.kind === "quiz_leak");
  if (leak?.detected && leak.value !== null && leak.n >= MIN_GROUP) {
    const rate = leak.value;
    const lost = Math.round(rate * leak.n);
    const restN = proof.questions.reduce((n, q) => n + q.people_reached, 0) - leak.n;
    const restLost = Math.max(0, proof.questions.reduce((n, q) => n + q.people_lost, 0) - lost);
    if (restN >= MIN_GROUP) {
      const usual = restLost / restN;
      const pooled = (lost + restLost) / (leak.n + restN);
      const p = pOf((rate - usual) / Math.sqrt(pooled * (1 - pooled) * (1 / leak.n + 1 / restN)));
      // It was picked as the worst of the questions, so it answers for all of them.
      const q = Math.min(1, p * proof.questions.length);
      if (rate > usual && (leak.ci_low ?? 0) > usual && q <= LEVEL) {
        out.push({
          id: "question_loses_people", topic: "quiz", claim_key: "question_loses_people", subject: questionName(leak.subject_key ?? ""),
          list: "not_working", rank: 50, value: rate, unit: "share", low: leak.ci_low, high: leak.ci_high, n: leak.n, evidence: "likely",
          basis: "onboarding.findings", caveat: "plain_count",
          say: (name) => `${name} loses ${sized(rate, "share")} of the people who see it, more than the other questions.`,
          method: "Share who left at this question against the other questions, corrected for picking the worst one.",
          groups: [group("This question", leak.n, { count: lost, rate, rate_low: leak.ci_low, rate_high: leak.ci_high }), group("Other questions", restN, { count: restLost, rate: usual })],
          p, q,
        });
      }
    }
  }
  return out;
}

const adLabel = (a: AdAttributionRow): string =>
  channelLabel(a.source || "direct", [a.campaign, a.ad_id].find((part) => part && part.toLowerCase() !== "none") ?? "");

const stepPlace = (key: string): string =>
  key === "landing" ? "before starting the quiz" : key === "claim" ? "when asked to claim an offer" : `at ${questionName(key)}`;

function channelFindings(rep: TeamReport): Finding[] {
  const out: Finding[] = [];
  const ads = rep.ad_attribution.filter((a) => a.visits > 0);
  const best = Math.max(0, ...rep.bandit_comparison.price_tiers.map((t) => t.margin_per_order_cents));
  const kept = (a: AdAttributionRow): number => (a.net_contribution_per_visitor_cents ?? 0) * a.visits;
  const waiting = (a: AdAttributionRow): number => Math.max(0, a.offers - a.mature_offers);
  const sum = (rows: AdAttributionRow[], of: (a: AdAttributionRow) => number): number => rows.reduce((t, a) => t + of(a), 0);
  /** Money per visit. No sale can keep more than the best margin, which bounds the spread. */
  const perVisit = (total: number, visits: number) => {
    const mean = total / visits;
    const padded = Math.min(best, (Math.max(0, total) + best) / (visits + 1));
    return { mean, variance: (best * padded - padded ** 2) / visits };
  };
  // People whose offer is still young may yet buy, so each channel is tested the way that is hardest on the claim:
  // "earns less" drops this channel's waiting people, "earns more" drops everyone else's.
  const tests = ads.flatMap((ad) => {
    const rest = ads.filter((a) => a !== ad);
    const restVisits = sum(rest, (a) => a.visits);
    const settled = ad.visits - waiting(ad);
    const restSettled = restVisits - sum(rest, waiting);
    if (ad.mature_offers < MIN_GROUP || sum(rest, (a) => a.mature_offers) < MIN_GROUP || settled < MIN_GROUP || restSettled < MIN_GROUP) return [];
    const more = kept(ad) / ad.visits > sum(rest, kept) / restVisits;
    const a = perVisit(kept(ad), more ? ad.visits : settled);
    const b = perVisit(sum(rest, kept), more ? restSettled : restVisits);
    const own = perVisit(kept(ad), ad.visits);
    return [{ ad, more, own: gap(own.mean, own.variance), rest: sum(rest, kept) / restVisits, restVisits, gap: gap(a.mean - b.mean, a.variance + b.variance) }];
  });
  const adjusted = adjust(tests.map((t) => t.gap.p));
  const decided = tests
    .map((t, i) => ({ ...t, q: adjusted[i] ?? 1 }))
    .filter((t) => t.q <= LEVEL && t.gap.value > 0 === t.more);
  const value = (t: (typeof decided)[number]): number => t.ad.net_contribution_per_visitor_cents ?? 0;
  const free = (a: AdAttributionRow): boolean => a.is_zero_cac === true;
  const top = decided.filter((t) => t.more && t.ad.source.trim().toLowerCase() !== "direct").sort((a, b) => value(b) - value(a))[0];
  const bottom = decided.filter((t) => !t.more && !free(t.ad)).sort((a, b) => value(a) - value(b))[0];
  for (const t of [top, bottom]) {
    if (!t) continue;
    const cents = Math.max(0, value(t));
    out.push({
      id: `channel_value:${t.more ? "best" : "worst"}`, topic: "channels", claim_key: "channel_value", subject: adLabel(t.ad), tagged: true,
      list: t.more ? "working" : "not_working", rank: t.more ? 50 : 20, value: cents, unit: "cents_per_visit",
      low: Math.max(0, t.own.low), high: t.own.high, n: t.ad.visits, evidence: "likely", basis: "ad_attribution", caveat: "association",
      say: (name) => `${name} earns ${dollars(cents)} per visit so far, ${t.more ? "more" : "less"} than the other channels.`,
      method: "Money kept per visit against all other channels, corrected across channels. Waiting offers are counted in the way hardest on the claim.",
      groups: [group("This channel", t.ad.visits, { count: t.ad.orders, mean_cents: value(t) }), group("Other channels", t.restVisits, { mean_cents: t.rest })],
      p: t.gap.p, q: t.q,
    });
  }

  const leak = rep.onboarding.findings.find((f) => f.kind === "channel_leak");
  const steps = rep.onboarding.channels.flatMap((c) => c.steps.filter((s) => s.step_key === leak?.segment_key).map((s) => ({ channel: c.channel, ...s })));
  const own = steps.find((s) => s.channel === leak?.subject_key);
  const rest = steps.filter((s) => s !== own).reduce((t, s) => ({ n: t.n + s.left.n, count: t.count + s.left.count }), { n: 0, count: 0 });
  if (leak?.detected && leak.value !== null && own && Math.min(own.left.n, rest.n) >= MIN_GROUP) {
    const points = leak.value;
    out.push({
      id: "channel_leak", topic: "channels", claim_key: "channel_leak", subject: channelLabel(own.channel, ""), tagged: true, list: "not_working", rank: 60,
      value: points, unit: "pp", low: leak.ci_low, high: leak.ci_high, n: leak.n, evidence: "likely", basis: "onboarding.findings", caveat: "association",
      say: (name) => `People from ${name} leave ${sized(points, "pp")} more often than others ${stepPlace(own.step_key)}.`,
      method: "Difference in the share who left at this step, corrected across channels and steps.",
      groups: [shareGroup("This channel", own.left), group("Other channels", rest.n, { count: rest.count, rate: rest.count / rest.n })], q: own.q_value,
    });
  }
  if (ads.length > 0 && out.length === 0) {
    out.push({
      ...NOTHING, id: "channels_undecided", topic: "channels", claim_key: "channels_undecided", subject: "Channels", list: "uncertain", rank: 60,
      n: sum(ads, (a) => a.visits), evidence: "none", basis: "ad_attribution", caveat: tests.length ? "no_clear_answer" : "not_enough_people",
      say: () => "No channel stands out from the others yet.",
      method: "Money kept per visit against all other channels, corrected across channels.",
      groups: [group("All channels", sum(ads, (a) => a.visits))],
    });
  }
  return out;
}

/** Offers under 7 days old, dated from the daily offer counts (whole UTC days). */
function pendingOffers(rep: TeamReport): Pick<VerdictPending, "offers_waiting" | "next_ready_on" | "all_ready_on" | "sentence"> {
  const waiting = rep.kpis.immature_offers;
  const ready = (day: string): string => new Date(Date.parse(day) + OFFER_DAYS * DAY_MS).toISOString().slice(0, 10);
  let [left, oldest, newest] = [waiting, "", ""];
  for (const { day, offers } of [...rep.daily].reverse()) {
    if (left <= 0) break;
    if (offers <= 0) continue;
    newest ||= day;
    oldest = day;
    left -= offers;
  }
  return {
    offers_waiting: waiting,
    next_ready_on: oldest ? ready(oldest) : null,
    all_ready_on: newest ? ready(newest) : null,
    sentence: waiting
      ? `${count(waiting)} ${waiting === 1 ? "offer is" : "offers are"} less than ${OFFER_DAYS} days old, so ${waiting === 1 ? "it is" : "they are"} not counted yet.`
      : "No offers are waiting to be counted.",
  };
}

const FIXES: Partial<Record<VerdictClaimKey, string>> = {
  quiz_finished: "Find out why people leave the quiz early.",
  offer_claimed: "Find out why people do not claim an offer after the quiz.",
  checkout_reached: "Find out why people with an offer do not reach checkout.",
  checkout_paid: "Find out why people at checkout do not pay.",
};

function chooseActions(rep: TeamReport, shown: Finding[]): Action[] {
  const has = (key: VerdictClaimKey, list: VerdictList) => shown.find((f) => f.claim_key === key && f.list === list);
  const channelSays = (f: Finding | undefined, verdicts: string[]) =>
    rep.ad_attribution.some((a) => adLabel(a) === f?.subject && verdicts.includes(a.channel_action ?? ""));
  const out: Action[] = [];
  const add = (key: VerdictActionKey, why: Finding | undefined, say: Action["say"], effect = false) => {
    if (why) out.push({ key, why, say, effect });
  };
  const broken = has("split_check", "not_working");
  const best = has("channel_value", "working");
  const worst = has("channel_value", "not_working");
  const stop = shown.find((f) => f.list === "not_working" && FIXES[f.claim_key]);
  add("fix_split", broken, () => "Find out why the split is uneven before using any pricing result.");
  add("pause_channel", channelSays(worst, ["pause"]) ? worst : undefined, (name) => `Pause ${name} for now.`);
  add("fix_step", stop, () => FIXES[stop!.claim_key]!);
  add("keep_smart_pricing", has("smart_pricing_vs_random", "working"), () => "Keep smart pricing on.", true);
  add("fix_question", has("question_loses_people", "not_working"), (name) => `Make ${name} easier to answer.`);
  add("grow_channel", channelSays(best, ["scale", "organic"]) ? best : undefined, (name) => `Bring in more people through ${name}.`);
  if (out.length < MAX_NEXT && !broken) {
    add("collect_more", shown.find((f) => f.list === "uncertain"), () => "Keep sending visitors through the quiz, then check again.");
  }
  return out.slice(0, MAX_NEXT);
}

function decideOverall(findings: Finding[]): { overall: VerdictOverall; key: string; text: string; headline: string } {
  const pricing = findings.find((f) => f.claim_key === "smart_pricing_vs_random");
  const split = findings.find((f) => f.claim_key === "split_check");
  const business = findings.filter((f) => f.topic !== "data_quality");
  const problems = business.some((f) => f.list === "not_working");
  const decided = business.some((f) => f.list !== "uncertain");
  if (split?.list === "not_working") {
    return { overall: "not_working", key: "split_failed", text: "The split between groups is uneven, so no pricing result counts.", headline: "Not working: the split between groups is uneven" };
  }
  if (!pricing || pricing.caveat === "not_enough_people" || pricing.caveat === "split_not_fair") {
    return { overall: "too_early", key: "pricing_not_readable", text: `Smart pricing is not judged until both groups have ${MIN_GROUP} offers at least ${OFFER_DAYS} days old and a fair split.`, headline: "Too early to tell if it is working" };
  }
  if (pricing.list === "not_working") {
    return { overall: "not_working", key: "pricing_behind", text: "Smart pricing earns less than random discounts.", headline: "Not working: smart pricing earns less than random" };
  }
  if (pricing.list === "working") {
    return problems
      ? { overall: "mixed", key: "pricing_ahead_with_problems", text: "Smart pricing earns more, but at least one other part is not working.", headline: "Mixed: smart pricing earns more, but problems remain" }
      : { overall: "working", key: "pricing_ahead", text: "Smart pricing earns more and nothing else is clearly failing.", headline: "Working so far: smart pricing earns more" };
  }
  return decided
    ? { overall: "mixed", key: "pricing_undecided", text: "Smart pricing has no clear answer yet, but other parts do.", headline: "Mixed: smart pricing is not settled yet" }
    : { overall: "too_early", key: "nothing_decided", text: "There are enough people to look, but nothing has a clear answer yet.", headline: "Too early to tell if it is working" };
}

function buildFindings(scope: Scope, rep: TeamReport): Verdict {
  if (rep.scope !== scope) throw new Error("The report belongs to the other scope.");
  const questions: Question[] = [];
  const all = [...pricingFindings(rep, questions), ...quizFindings(rep, questions), ...funnelFindings(rep, questions), ...channelFindings(rep)]
    .sort((a, b) => a.rank - b.rank);
  const taken: Record<VerdictList, number> = { working: 0, not_working: 0, uncertain: 0 };
  const [shown, hidden]: [Finding[], Finding[]] = [[], []];
  for (const f of all) (taken[f.list]++ < MAX_PER_LIST ? shown : hidden).push(f);
  const { overall, key, text, headline } = decideOverall(all);
  return {
    scope, generated_at: rep.generated_at, overall, rule: { key, text },
    headline: scope === "synthetic" ? `Simulated data. ${headline}` : headline,
    shown, hidden, actions: chooseActions(rep, shown),
    pending: { ...pendingOffers(rep), questions },
  };
}

// ---------------------------------------------------------------------------
// Claude's wording
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the product agent for Orient Sleep, a $25 one-night sleep test sold through a quiz. You tell busy people, in plain words, whether it is working.

You get a finished verdict as JSON. Every decision in it is final. Reword each "says" sentence so it reads naturally. Do not add, drop, merge or reinterpret anything.

An automated screen rejects the whole reply if any rule is broken:
- One short sentence per id, at most 25 words. Use every id exactly once and no others.
- Use only numbers from that same item, as digits, with the same unit ($, %, points). No fractions, no number words.
- Keep the same direction: more stays more, less stays less.
- Never say one thing causes, drives, leads to or explains another, unless the item has "price_test": true.
- No certainty words: definitely, always, never, clearly, proven, guaranteed, will.
- Items in the "uncertain" list must sound unsure: use yet, may, might, could, still or too early.
- Mention only what is in that item. Copy names like CHANNEL_1 exactly. Copy quoted answers exactly.
- No jargon: no p-value, significant, lift, conversion, bandit, funnel, sample size, confidence interval.
- Say "people", not "customers" or "users". No links, em dashes, exclamation marks or markdown.
- "headline": at most 12 words, no numbers. It answers "is it working?" and must agree with "overall": "working" says working, "mixed" says mixed, "not_working" says not working, "too_early" says too early.
- If "data" is "simulated", the headline must contain the word "simulated", and nothing may call the data real or live.

Output only one JSON object: {"headline": "...", "items": {"<id>": "..."}, "next": {"<id>": "..."}}`;

const CAUSAL =
  /\b(?:caus\w*|driv(?:e|es|en|ing)|drove|(?:lead|leads|led|leading) to|because|due to|thanks to|results? in|resulted in|explains?|makes|made|boost\w*|rais(?:e|es|ed|ing)|increas\w*|reduc\w*|lower(?:s|ed|ing)|improv\w*|hurts?|helps?|affects?|impacts?)\b/i;
const CERTAIN =
  /\b(?:definite\w*|certain(?:ly|ty)?|guarantee\w*|prove[ns]?|proves|proving|proof|always|never|undoubted\w*|undeniabl\w*|no doubt|without doubt|clearly|surely|for sure|will|must|(?:strong|clear|solid) evidence)\b/i;
const JARGON =
  /\b(?:p[- ]?values?|pp|ci|auc|srm|fdr|cac|bandits?|propensit\w*|confidence|statistic\w*|significan\w*|posterior|thompson|chi[- ]square|holdout|elasticit\w*|bits|hypothes[ie]s|sample|variance|lift|conversions?|funnel|cohorts?|wilson|bayes\w*|correlat\w*|regression|claimants?)\b/i;
const UNSURE = /\b(?:yet|may|might|could|cannot tell|can't tell|too early|too few|unclear|not clear|not sure|still|not enough|so far)\b/i;
const NUMBER_WORDS =
  /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozens?|hundreds?|thousands?|millions?|half|halves|thirds?|quarters?|twice|double[ds]?|triple[ds]?)\b/i;
/** Things a sentence may only bring up when its own item is about them. */
const TOPICS: readonly RegExp[] = [
  /smart pricing/i, /\bdiscounts?\b|\boff\b/i, /random/i, /\bchannels?\b|\bcampaigns?\b|\bads?\b|\badvert\w*/i, /checkout/i, /\bsplit\b/i,
  /\bquiz\b/i, /\boffers?\b/i, /\bquestions?\b/i, /\bprofit\w*|\brevenue\b/i,
  /\b(?:refund|repeat|return|retention|subscri\w*|emails?|reminders?|heat ?map|partner|phone|mobile|desktop|weekends?|weekdays?|age|gender|women|men)\b/i,
];
const NEGATIVE = /\b(?:not|fail\w*|weak|poor|broken|only|few|fewer|bad)\b|n't\b/i;
const POSITIVE = /\b(?:great|good|healthy|strong|well|success\w*|works|working|win(?:s|ning)?|best)\b/i;

interface Amount {
  kind: "$" | "%" | "points" | "plain";
  n: number;
  digits: number;
}

function amounts(text: string): Amount[] {
  return [...text.matchAll(/(\$\s?)?(\d[\d,]*(?:\.\d+)?)([\s-]*(?:%|percent(?!age)\b)|[\s-]*(?:percentage )?points?\b|[\s-]*cents?\b)?/gi)].map(([, dollar, digits = "", unit = ""]) => {
    const n = Number(digits.replaceAll(",", ""));
    const places = digits.split(".")[1]?.length ?? 0;
    if (/cent/i.test(unit) && !/percent/i.test(unit)) return { kind: "$", n: n / 100, digits: places + 2 };
    return { kind: dollar ? "$" : /%|percent\b/i.test(unit) ? "%" : /point/i.test(unit) ? "points" : "plain", n, digits: places };
  });
}

/** True when `said` is a known number, or a fair rounding of one, in the same unit. */
const backed = (said: Amount, known: Amount[]): boolean =>
  known.some((k) => {
    if (k.kind !== said.kind) return false;
    const off = Math.abs(k.n - said.n);
    return off < 1e-9 || (off <= 0.5 / 10 ** said.digits + 1e-9 && off <= 0.05 * Math.abs(k.n));
  });

function exact(f: Finding): Amount[] {
  if (f.value === null || f.unit === null) return [];
  const size = Math.abs(f.value);
  const kind = f.unit === "pp" ? "points" : f.unit === "share" || f.unit === "percent" ? "%" : "$";
  return [{ kind, n: f.unit === "share" ? size * 100 : kind === "$" ? size / 100 : size, digits: 9 }];
}

/** A line without the quoted quiz answers it was given, whose own words ("Proof skepticism") are not claims. */
const unquoted = (text: string, source: string): string =>
  text.replace(/["\u201c]([^"\u201c\u201d]+)["\u201d]/g, (whole, quoted: string) => (source.includes(`"${quoted}"`) ? "" : whole));

/** Checks every line has to pass. `source` is the rule-based text the line may draw on. */
function wordingProblem(text: string, source: string, known: Amount[], scope: Scope, tags: readonly RegExp[]): string | null {
  const plain = unquoted(text, source).replace(/\bCHANNEL_\d+\b/g, "");
  if (containsEmailMarker(text) || /https?:|www\.|[_{}<>]|\butm\b/i.test(plain) || tags.some((tag) => tag.test(plain) && !tag.test(source))) return "link_tag";
  if ((text.match(/\bCHANNEL_\d+\b/g) ?? []).some((token) => !source.includes(token))) return "unknown_item";
  if (!amounts(plain).every((said) => backed(said, known))) return "unknown_number";
  if (NUMBER_WORDS.test(plain) && !NUMBER_WORDS.test(source)) return "unknown_number";
  if (JARGON.test(plain)) return "jargon";
  if (scope === "synthetic" ? /\b(?:real|live|actual|genuine|customers?)\b/i.test(plain) : /simulat|\bfake\b|\bdemo\b/i.test(plain)) return "wrong_scope";
  if (TOPICS.some((topic) => topic.test(plain) && !topic.test(source))) return "unknown_item";
  return /["\u201c\u201d]/.test(plain) ? "unknown_item" : null;
}

function itemProblem(line: string, f: Finding, rule: string, scope: Scope, tags: readonly RegExp[]): string | null {
  if (line.split(/\s+/).length > 30) return "too_long";
  const shared = wordingProblem(line, rule, [...amounts(rule), ...exact(f), { kind: "plain", n: f.n, digits: 9 }], scope, tags);
  if (shared) return shared;
  const [text, says] = [unquoted(line, rule), unquoted(rule, rule)];
  if (f.caveat !== "random_group" && CAUSAL.test(text)) return "causal_claim";
  if (f.evidence !== "strong" && CERTAIN.test(text)) return "overclaim";
  if (f.list === "uncertain") return UNSURE.test(text) ? null : "overclaim";
  const up = /\b(?:more|higher|ahead|better|above|raises)\b/i;
  const down = /\b(?:less|fewer|lower|behind|worse|below)\b/i;
  const [saysUp, saysDown] = [up.test(says), down.test(says)];
  if ((saysUp && !saysDown && (down.test(text) || !up.test(text))) || (saysDown && !saysUp && (up.test(text) || !down.test(text)))) return "wrong_direction";
  if (f.list === "working" && NEGATIVE.test(text) && !NEGATIVE.test(says)) return "wrong_direction";
  if (f.list === "not_working") {
    if (POSITIVE.test(text)) return "wrong_direction";
    if (/\bmost\b/i.test(text) && !/\bnot\b|n't\b|\bleave\b|\bstop\b/i.test(text)) return "wrong_direction";
  }
  return null;
}

const ACTION_WORDS: Readonly<Record<VerdictActionKey, RegExp>> = {
  fix_split: /\b(?:split|uneven)\b/i,
  pause_channel: /\b(?:pause|stop)\b/i,
  fix_step: /\b(?:why|fix|look|find|check)\b/i,
  fix_question: /\b(?:easier|simpler|simplify|shorten|shorter|rewrite)\b/i,
  keep_smart_pricing: /\b(?:keep|leave)\b/i,
  grow_channel: /\b(?:more|grow)\b/i,
  collect_more: /\b(?:keep|more|send)\b/i,
};

function actionProblem(text: string, a: Action, says: string, scope: Scope, tags: readonly RegExp[]): string | null {
  if (text.split(/\s+/).length > 30) return "too_long";
  const shared = wordingProblem(text, says, amounts(says), scope, tags);
  if (shared) return shared;
  if (CAUSAL.test(text)) return "causal_claim";
  if (CERTAIN.test(text)) return "overclaim";
  if (!ACTION_WORDS[a.key].test(text) || (/\bnot\b|n't\b|\bavoid\b/i.test(text) && !/\bnot\b/i.test(says))) return "wrong_direction";
  return null;
}

function headlineProblem(text: string, v: Verdict, tags: readonly RegExp[]): string | null {
  if (text.split(/\s+/).length > 12) return "too_long";
  const shared = wordingProblem(text, `${v.headline} ${v.rule.text}`, [], v.scope, tags);
  if (shared) return shared;
  if (CAUSAL.test(text)) return "causal_claim";
  if (CERTAIN.test(text)) return "overclaim";
  if (v.scope === "synthetic" && !/simulated/i.test(text)) return "wrong_scope";
  const says: Record<VerdictOverall, boolean> = {
    working: /\bworking\b|\bworks\b/i.test(text) && !/\bnot\b|n't\b|\bmixed\b|\btoo early\b/i.test(text),
    mixed: /\bmixed\b/i.test(text),
    not_working: /\bnot working\b|\bnot work\b|n't work/i.test(text),
    too_early: /\btoo early\b/i.test(text),
  };
  if (!says[v.overall]) return "wrong_direction";
  // "Smart pricing earns more" is itself a claim, so it needs a decided pricing item behind it.
  const pricing = v.shown.find((f) => f.claim_key === "smart_pricing_vs_random");
  if (/smart pricing/i.test(text)) {
    if (/\b(?:more|ahead|works|better|wins?|beats?)\b/i.test(text) && pricing?.list !== "working") return "overclaim";
    if (/\b(?:less|behind|worse|loses?|fails?)\b/i.test(text) && pricing?.list !== "not_working") return "overclaim";
  }
  return null;
}

interface Wording {
  source: "claude" | "rules";
  model_id: string;
  headline: string;
  items: Map<Finding, string>;
  actions: Map<Action, string>;
}

function rulesWording(v: Verdict): Wording {
  return {
    source: "rules", model_id: "rules", headline: v.headline,
    items: new Map(v.shown.map((f) => [f, f.say(f.subject)])),
    actions: new Map(v.actions.map((a) => [a, a.say(a.why.subject)])),
  };
}

/** Link tags in the report as whole-word patterns, so a reply that somehow repeats one is refused. */
function tagPatterns(rep: TeamReport): RegExp[] {
  const tags = rep.ad_attribution.flatMap((a) => [a.source, a.campaign, a.ad_id, channelLabel(a.source, "")]);
  return [...new Set(tags.map((t) => t.trim().toLowerCase()))]
    .filter((t) => t.length >= 3 && t !== "none")
    .map((t) => new RegExp(`(?<!\\w)${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`, "i"));
}

async function claudeWording(env: IntegrationSecrets, v: Verdict, rep: TeamReport): Promise<Wording | null> {
  const names = [...new Set(v.shown.filter((f) => f.tagged).map((f) => f.subject))];
  const nameFor = (f: Finding): string => (f.tagged ? `CHANNEL_${names.indexOf(f.subject) + 1}` : f.subject);
  const ids = new Map(v.shown.map((f) => [f, f.say(nameFor(f))]));
  const steps = new Map(v.actions.map((a) => [a, a.say(nameFor(a.why))]));
  const event = "claude_team_verdict_fallback";
  const reply = await askClaudeForJson(env, {
    event,
    system: SYSTEM_PROMPT,
    userContent: JSON.stringify({
      data: v.scope === "synthetic" ? "simulated" : "live",
      overall: v.overall,
      overall_reason: v.rule.text,
      headline: v.headline,
      items: v.shown.map((f) => ({
        id: f.id, list: f.list, topic: f.topic, says: ids.get(f), evidence: f.evidence, price_test: f.caveat === "random_group",
      })),
      next: v.actions.map((a) => ({ id: a.key, says: steps.get(a) })),
    }),
    maxTokens: 1100,
    temperature: 0.25,
  });
  if (!reply) return null;

  const { json, model } = reply;
  const lines = (key: string): Record<string, unknown> => {
    const raw = json[key];
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  };
  const [items, next] = [lines("items"), lines("next")];
  const tags = tagPatterns(rep);
  const headline = cleanModelText(json["headline"]);
  const problem = (): string | null => {
    if (Object.keys(items).some((id) => !v.shown.some((f) => f.id === id)) || Object.keys(next).some((id) => !v.actions.some((a) => a.key === id))) return "unknown_item";
    if (!headline) return "incomplete_json";
    const bad = headlineProblem(headline, v, tags);
    if (bad) return bad;
    for (const [f, says] of ids) {
      const text = cleanModelText(items[f.id]);
      const why = text ? itemProblem(text, f, says, v.scope, tags) : "incomplete_json";
      if (why) return why;
    }
    for (const [a, says] of steps) {
      const text = cleanModelText(next[a.key]);
      const why = text ? actionProblem(text, a, says, v.scope, tags) : "incomplete_json";
      if (why) return why;
    }
    return null;
  };
  const reason = problem();
  if (reason) {
    logFallback(event, reason);
    return null;
  }
  const named = (text: string): string => text.replace(/\bCHANNEL_(\d+)\b/g, (_, i: string) => names[Number(i) - 1] ?? "");
  return {
    source: "claude", model_id: model, headline,
    items: new Map(v.shown.map((f) => [f, named(cleanModelText(items[f.id]))])),
    actions: new Map(v.actions.map((a) => [a, named(cleanModelText(next[a.key]))])),
  };
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

const pText = (p: number): string => (p < 0.001 ? "under 0.001" : p.toFixed(3));

function statOf(f: Finding, shown: boolean): VerdictStat {
  const visits = f.claim_key === "channel_value";
  const rows = f.groups.flatMap((g) => [
    ...(g.n !== null ? [{ label: `${g.label}: ${visits ? "visits" : "people"}`, value: count(g.n) }] : []),
    ...(g.rate !== null
      ? [{
          label: `${g.label}: rate`,
          value: [
            `${(g.rate * 100).toFixed(1)}%`,
            g.count !== null ? ` (${count(g.count)})` : "",
            g.rate_low !== null && g.rate_high !== null ? `, 95% range ${(g.rate_low * 100).toFixed(1)}% to ${(g.rate_high * 100).toFixed(1)}%` : "",
          ].join(""),
        }]
      : []),
    ...(g.mean_cents !== null ? [{ label: `${g.label}: money kept per ${visits ? "visit" : "offer"}`, value: exactText(g.mean_cents, "cents_per_offer") }] : []),
  ]);
  const { value, unit, low, high } = f;
  if (value !== null && unit) rows.push({ label: "Result", value: exactText(value, unit) });
  if (low !== null && high !== null && unit) rows.push({ label: "95% range", value: `${exactText(low, unit)} to ${exactText(high, unit)}` });
  if (typeof f.p === "number") rows.push({ label: "p-value", value: pText(f.p) });
  if (typeof f.q === "number") rows.push({ label: "Adjusted p-value", value: pText(f.q) });
  return {
    id: f.id, claim_key: f.claim_key, topic: f.topic, subject: f.subject, list: f.list, shown, basis: f.basis, method: f.method, groups: f.groups,
    value, unit, range_low: low, range_high: high, p_value: f.p ?? null, adjusted_p: f.q ?? null, rows,
  };
}

/**
 * Deterministic fingerprint of everything that affects the Claude-worded verdict
 * (explicitly omitting `generated_at` so identical findings hit cache across timestamps).
 */
export function verdictInputFingerprint(env: IntegrationSecrets, scope: Scope, rep: TeamReport): string {
  const v = buildFindings(scope, rep);
  const model = env.ANTHROPIC_MODEL?.trim() || "claude-haiku-4-5-20251001";
  return JSON.stringify({
    version: "v2",
    scope: v.scope,
    model,
    overall: v.overall,
    rule: v.rule.text,
    headline: v.headline,
    shown: v.shown.map((f) => ({
      id: f.id,
      list: f.list,
      topic: f.topic,
      subject: f.subject,
      value: f.value,
      unit: f.unit,
      low: f.low,
      high: f.high,
      n: f.n,
      evidence: f.evidence,
      basis: f.basis,
      caveat: f.caveat,
      p: f.p ?? null,
      q: f.q ?? null,
      groups: f.groups ?? null,
      says: f.say(f.subject),
    })),
    hidden: v.hidden.map((f) => ({
      id: f.id,
      list: f.list,
      topic: f.topic,
      subject: f.subject,
    })),
    actions: v.actions.map((a) => ({
      key: a.key,
      why_id: a.why.id,
      says: a.say(a.why.subject),
    })),
    pending: v.pending,
  });
}

export async function writeTeamVerdict(env: IntegrationSecrets, scope: Scope, rep: TeamReport): Promise<TeamVerdictResponse> {
  const v = buildFindings(scope, rep);
  const words = (isAiLive(env) ? await claudeWording(env, v, rep) : null) ?? rulesWording(v);
  const list = (name: VerdictList): VerdictItem[] =>
    v.shown.filter((f) => f.list === name).map((f) => ({
      id: f.id, topic: f.topic, claim_key: f.claim_key, subject: f.subject, value: f.value, unit: f.unit, range_low: f.low, range_high: f.high,
      n: f.n, evidence: f.evidence, basis: f.basis, caveat_key: f.caveat, sentence: words.items.get(f) ?? "", caveat: CAVEATS[f.caveat],
      value_text: f.value !== null && f.unit ? sized(f.value, f.unit) : null,
    }));
  const next = v.actions.map((a): VerdictAction => {
    const { value, unit, low, high } = a.why;
    return {
      id: a.key, action_key: a.key, subject: a.why.subject, why_item_id: a.why.id,
      expected_effect:
        a.effect && value !== null && unit && low !== null && high !== null
          ? { value, unit, range_low: low, range_high: high, text: `About ${sized(value, unit)} more per offer, if the gap holds.` }
          : null,
      confidence: a.why.evidence, sentence: words.actions.get(a) ?? "",
    };
  });
  return {
    ok: true, scope, scope_label: scope === "synthetic" ? "Simulated data" : "Live data", generated_at: v.generated_at,
    source: words.source, model_id: words.model_id, overall: v.overall, overall_rule: v.rule, headline: words.headline,
    working: list("working"), not_working: list("not_working"), uncertain: list("uncertain"), next, pending: v.pending,
    details: { min_group: MIN_GROUP, offer_days: OFFER_DAYS, stats: [...v.shown.map((f) => statOf(f, true)), ...v.hidden.map((f) => statOf(f, false))] },
  };
}
