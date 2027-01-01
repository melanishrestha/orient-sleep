//! How close are we to proving which quiz answers predict buying, and what should happen next?
//!
//! Buying outcomes use only the matured random holdout. Pace also counts recent assignments,
//! and drop-off describes all resolved quiz exposures, including people who never got an offer.
//! Nothing here sets a price.

use crate::analysis::{
    mover_diff_pp, stratified_diff, stratified_mover_wilson, tier_index, two_sided_p,
    IntentSignalRow, RecordOffer, RecordVisit, StepDropoffRow, ONE_DAY_MS, SEVEN_DAYS_MS,
};
use crate::{benjamini_hochberg, wilson_95, CheckStatus, SRM_MIN_N};
use causal_engine::{cholesky_solve_in_place, stable_order, stable_sort};
use orion_core::{
    all_branch_keys, branch_key_for_q1, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS,
    TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};

/// Fewest matured holdout people in every compared group before any number is shown.
pub const MIN_GROUP: usize = SRM_MIN_N;
/// Quiz steps that may shape a price. Q1, Q2 and Q4 are sleep symptoms and never do.
pub const PRICING_STEPS: [usize; 4] = [2, 4, 5, 6];

const LEVEL: f64 = 0.05;
/// The planned sample is sized to catch a difference this large, four times in five.
const PLANNED_EFFECT: f64 = 0.10;
const Z_POWER_80: f64 = 0.8416212335729143;
/// Fixed number of observations setting the scale of each sequential mixture.
const DAILY_RHO: f64 = 25.0;
const RATE_WINDOW_DAYS: i64 = 14;
const SIGNAL_KEPT_PCT: f64 = 80.0;
const SMALL_SHARE_PCT: f64 = 10.0;
const TOP_COMBINATIONS: usize = 5;
const FOLDS: usize = 5;

const TIERS: usize = DISCOUNT_TIERS_CENTS.len();
/// Four answers for Q1, four for each Q2 branch, four for each of Q3 to Q7.
const ANSWERS: usize = 40;
const Q2_FIRST: usize = 4;
const Q3_FIRST: usize = 20;
const NONE: usize = usize::MAX;

// ---------------------------------------------------------------------------
// Report shape. `result` is null until every compared group reaches `MIN_GROUP`.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProofStatus {
    Pending,
    Ready,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofReport {
    /// `failed` means the random split itself looks broken, so `findings` stays empty.
    pub randomization: CheckStatus,
    /// Explains why a failed draw cannot support a buying conclusion.
    #[serde(default)]
    pub randomization_reason: Option<String>,
    pub min_sample: usize,
    pub clock: ProofClock,
    pub answers: Vec<AnswerProof>,
    pub discount_response: Vec<DiscountResponse>,
    pub group_pricing: Vec<GroupPricing>,
    pub questions: Vec<QuestionValue>,
    pub shortest_quiz: ShortestQuiz,
    pub combinations: Combinations,
    pub findings: Vec<Finding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofClock {
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub result: Option<ProofClockResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofClockResult {
    /// Headline: average progress towards the planned sample, over the six questions everyone is
    /// asked.
    pub percent: f64,
    /// When the last of those answers reaches it. Null if any answer cannot be projected.
    pub expected_at: Option<String>,
    /// The same with Q2, whose follow-ups each reach only one path and so fill far slower.
    pub with_q2_percent: f64,
    pub with_q2_expected_at: Option<String>,
    pub answers_total: usize,
    pub answers_settled: usize,
    pub proven: usize,
    pub likely: usize,
    pub could_be_luck: usize,
    pub holdout_people_per_day: f64,
    /// People holding a random price whose 7 days are not up yet.
    pub waiting_to_mature: usize,
    pub planned_effect_pp: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    /// Predictive association that holds under daily looks. Answers are not randomized.
    Proven,
    /// Survives the false-discovery control for a single planned look.
    Likely,
    /// Looks like a win alone, but not once all answers are counted.
    CouldBeLuck,
    /// Planned sample reached and the fixed-look interval lies inside the planned effect.
    NoLargeDifference,
    NoDifferenceYet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerProof {
    pub question_key: String,
    pub branch_key: String,
    pub answer_index: usize,
    pub subject: String,
    pub used_for_pricing: bool,
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub result: Option<AnswerProofResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerProofResult {
    pub lift_pp: f64,
    pub ci_low_pp: f64,
    pub ci_high_pp: f64,
    pub p_value: f64,
    pub q_value: f64,
    pub verdict: Verdict,
    /// Evidence that stays valid however often the team looks.
    pub daily_q_value: f64,
    pub daily_low_pp: Option<f64>,
    pub daily_high_pp: Option<f64>,
    /// Looked like a win in the first half of the data and does not survive now.
    pub faded: bool,
    pub settled: bool,
    pub progress_pct: f64,
    /// Matured holdout people still to come to this question before the planned sample is full.
    pub more_people: usize,
    pub expected_at: Option<String>,
    /// The same if today's difference is the true one. Null when it is under one point.
    pub more_people_at_current_effect: Option<usize>,
    pub stability: Stability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StabilityLabel {
    HoldsUp,
    NotStableYet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stability {
    pub status: ProofStatus,
    pub more_needed: usize,
    pub first_half_pp: Option<f64>,
    pub second_half_pp: Option<f64>,
    pub channels_checked: usize,
    pub channels_agreeing: usize,
    /// Only for a difference worth checking (raw p at or under 0.05).
    pub label: Option<StabilityLabel>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscountNeed {
    /// $10 off lifts buying, and more than $3 off earns the most.
    NeedsDiscount,
    /// $10 off lifts buying, but $3 off still earns the most.
    LiftNotWorthIt,
    /// A lift of 10 points or more is ruled out; buys at least as often as most at $3 off.
    BuysAnyway,
    /// A lift of 10 points or more is ruled out; buys less often than most at $3 off.
    RarelyBuys,
    NotClearYet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscountResponse {
    pub question_key: String,
    pub answer_index: usize,
    pub subject: String,
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub result: Option<DiscountResponseResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscountResponseResult {
    pub buy_rate_300: f64,
    pub buy_rate_600: f64,
    pub buy_rate_1000: f64,
    /// Extra buying at $10 off compared with $3 off.
    pub uplift_pp: f64,
    pub ci_low_pp: f64,
    pub ci_high_pp: f64,
    pub q_value: f64,
    pub need: DiscountNeed,
    pub best_discount_cents: i64,
    /// Profit exceeds both alternatives after adjusting for selection across segments.
    pub best_is_clear: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GroupPricing {
    pub question_key: String,
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub result: Option<GroupPricingResult>,
}

/// Each half scores the policy picked on the other half.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GroupPricingResult {
    pub one_price_cents_per_100_offers: f64,
    pub by_group_cents_per_100_offers: f64,
    pub gain_cents_per_100_offers: f64,
    pub ci_low_cents: f64,
    pub ci_high_cents: f64,
    pub gain_is_clear: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionVerdict {
    Keep,
    Shorten,
    /// Predicts little the others do not, but prices read it, so prediction alone cannot cut it.
    KeptForPricing,
    CandidateToCut,
    NotClearYet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionValue {
    pub question_key: String,
    pub used_for_pricing: bool,
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub people_reached: usize,
    pub people_lost: usize,
    pub result: Option<QuestionValueResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionValueResult {
    /// Relative change in held-out squared error when removed (Q1 takes Q2 with it).
    /// Can exceed 100% or be negative. Intervals use a paired delta approximation.
    /// Null while the quiz as a whole does not yet beat guessing on people it has not seen.
    pub unique_share_pct: Option<f64>,
    pub unique_low_pct: Option<f64>,
    pub unique_high_pct: Option<f64>,
    /// Share this question would give if it were the only one asked (Q2 on top of Q1).
    pub alone_share_pct: Option<f64>,
    pub q_value: f64,
    /// Question whose answers move most closely with this one, 0 to 100. Null for Q2.
    pub most_similar_question: Option<String>,
    pub similarity_pct: Option<f64>,
    pub lost_pct: Option<f64>,
    pub loses_more_than_others: bool,
    pub verdict: QuestionVerdict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortestQuiz {
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    pub target_pct: f64,
    /// Also null when ready but the quiz does not yet beat guessing on people it has not seen.
    pub result: Option<ShortestQuizResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortestQuizResult {
    pub question_keys: Vec<String>,
    pub signal_kept_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Combinations {
    pub status: ProofStatus,
    pub n: usize,
    pub more_needed: usize,
    /// A simultaneous bound covers every eligible pair. A pair
    /// must beat everyone else and each of its two answers taken without the other.
    pub tested: usize,
    pub survived: usize,
    pub top: Vec<Combination>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Combination {
    pub subject: String,
    pub n: usize,
    pub lift_pp: f64,
    /// Widened because these are the strongest pairs, not pairs picked in advance.
    pub ci_low_pp: f64,
    pub ci_high_pp: f64,
    /// The larger lift of the two answers taken alone.
    pub best_single_pp: f64,
    pub q_value: f64,
    pub survives: bool,
    pub stability: Stability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Strength {
    /// Reserved for a predictive association (AnswerPredictsBuying), never causation.
    Proven,
    Likely,
    Suggestive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingKind {
    AnswerPredictsBuying,
    NeedsDiscount,
    GroupPricingGain,
    /// Legacy reports only. Pairs remain in the exploratory table.
    CombinationPredictsBuying,
    QuestionWorthKeeping,
    ShortestQuiz,
    QuestionToCut,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    pub kind: FindingKind,
    pub subject: String,
    pub effect: f64,
    /// `pp`, `cents_per_100_offers` or `pct_of_signal`.
    pub unit: String,
    pub strength: Strength,
    pub n: usize,
    pub stability: Option<StabilityLabel>,
}

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

type Cell = (usize, usize); // (bought, people)
type Cells = [Cell; TIERS];

#[derive(Clone, Copy)]
struct Person<'a> {
    tier: usize,
    bought: bool,
    answers: [usize; TOTAL_QUIZ_STEPS],
    offer: &'a RecordOffer,
}

/// Buying by answer and price for one set of people.
struct Table([Cells; ANSWERS]);

impl Table {
    fn new(people: &[Person], include: &dyn Fn(usize) -> bool) -> Self {
        let mut t = Table([Cells::default(); ANSWERS]);
        for (i, p) in people.iter().enumerate() {
            if include(i) {
                t.count(p);
            }
        }
        t
    }

    fn count(&mut self, p: &Person) {
        for &col in &p.answers {
            if let Some(cells) = self.0.get_mut(col) {
                add(&mut cells[p.tier], p.bought);
            }
        }
    }

    /// This answer, and everyone who answered the same question differently.
    fn split(&self, col: usize) -> (Cells, Cells) {
        let mut rest = Cells::default();
        for other in question_cols(col).filter(|&c| c != col) {
            merge(&mut rest, &self.0[other]);
        }
        (self.0[col], rest)
    }
}

fn add(cell: &mut Cell, bought: bool) {
    cell.0 += usize::from(bought);
    cell.1 += 1;
}

fn merge(into: &mut Cells, from: &Cells) {
    for (a, b) in into.iter_mut().zip(from) {
        a.0 += b.0;
        a.1 += b.1;
    }
}

fn minus(whole: &Cells, part: &Cells) -> Cells {
    std::array::from_fn(|t| {
        (
            whole[t].0.saturating_sub(part[t].0),
            whole[t].1.saturating_sub(part[t].1),
        )
    })
}

fn people_in(cells: &Cells) -> usize {
    cells.iter().map(|c| c.1).sum()
}

fn question_cols(col: usize) -> std::ops::Range<usize> {
    let first = col / 4 * 4;
    first..first + 4
}

fn step_cols(step: usize) -> std::ops::Range<usize> {
    match step {
        0 => 0..Q2_FIRST,
        1 => Q2_FIRST..Q3_FIRST,
        s => Q3_FIRST + (s - 2) * 4..Q3_FIRST + (s - 1) * 4,
    }
}

fn answer_col(step: usize, branch_key: &str, answer: usize) -> usize {
    if step >= TOTAL_QUIZ_STEPS || answer >= 4 {
        return NONE;
    }
    let branch = if step == 1 {
        all_branch_keys()
            .iter()
            .position(|&b| b == branch_key)
            .unwrap_or(NONE)
    } else {
        0
    };
    if branch == NONE {
        return NONE;
    }
    step_cols(step).start + branch * 4 + answer
}

fn missing(counts: &[usize]) -> usize {
    counts.iter().map(|&n| MIN_GROUP.saturating_sub(n)).sum()
}

/// At least 20 people overall, with support at all three random prices.
fn missing_contrast_group(cells: &Cells) -> usize {
    MIN_GROUP
        .saturating_sub(people_in(cells))
        .max(cells.iter().filter(|c| c.1 == 0).count())
}

fn missing_cells(cells: &Cells) -> usize {
    missing(&cells.map(|c| c.1))
}

fn status_of(more_needed: usize) -> ProofStatus {
    if more_needed == 0 {
        ProofStatus::Ready
    } else {
        ProofStatus::Pending
    }
}

/// Rounds for display and keeps NaN and infinity out of the JSON.
fn tidy(x: f64) -> f64 {
    if x.is_finite() {
        (x * 1e4).round() / 1e4
    } else {
        0.0
    }
}

/// `z` with this two-sided p-value.
fn z_for(two_sided: f64) -> f64 {
    let (mut lo, mut hi) = (0.0_f64, 10.0_f64);
    for _ in 0..50 {
        let mid = (lo + hi) / 2.0;
        if two_sided_p(mid) > two_sided {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    hi
}

fn iso_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil-from-days (Hinnant), proleptic Gregorian.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let (h, m, s) = (sod / 3600, sod / 60 % 60, sod % 60);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}Z")
}

/// Keep probabilities at full precision, including at numerical underflow.
fn probability(x: f64) -> f64 {
    if x.is_finite() {
        x.clamp(f64::MIN_POSITIVE, 1.0)
    } else {
        1.0
    }
}

/// Equal-tier contrast, variance proxy and log penalty. For a binary outcome with a
/// constant conditional mean, exp(lambda * (k - n * mean) - n * lambda^2 / 8)
/// is a nonnegative supermartingale. Mixing each lambda independently with a
/// centered normal of variance 4/rho gives log evidence
/// sum(2 * (k - n * mean)^2 / (n + rho) - ln(1 + n/rho) / 2).
/// Projecting that joint ellipsoid onto the contrast gives the proxy below.
/// With rho = 0 use the ordinary fixed-look bounded-sum inequality instead.
fn bounded_contrast(grp: &[Cell], rest: &[Cell], rho: f64) -> Option<(f64, f64, f64)> {
    let tiers = grp.len() as f64;
    if grp.is_empty() || grp.len() != rest.len() {
        return None;
    }
    let (mut diff, mut proxy, mut penalty) = (0.0, 0.0, 0.0);
    for (&g, &c) in grp.iter().zip(rest) {
        for ((k, n), sign) in [(g, 1.0), (c, -1.0)] {
            if n == 0 {
                return None;
            }
            let n = n as f64;
            diff += sign * k as f64 / n;
            proxy += (n + rho) / n.powi(2);
            if rho > 0.0 {
                penalty += (n / rho).ln_1p();
            }
        }
    }
    Some((diff / tiers, proxy / (4.0 * tiers.powi(2)), penalty))
}

/// Union over all 40 answers protects even a data-dependent subset of discoveries.
/// Assumes a growing cohort of independent people and stable within-cell probabilities.
fn look_every_day(grp: &[Cell], rest: &[Cell]) -> Option<(f64, f64, f64)> {
    let (diff, proxy, penalty) = bounded_contrast(grp, rest, DAILY_RHO)?;
    let log_bound = penalty + 2.0 * (ANSWERS as f64).ln();
    let adjusted = probability(((log_bound - diff.powi(2) / proxy) / 2.0).min(0.0).exp());
    let half = (proxy * (log_bound - 2.0 * LEVEL.ln())).sqrt();
    Some((adjusted, diff - half, diff + half))
}

/// Approximate two-sided score-test power under uniform random allocation to tiers.
/// The null uses the pooled rate, the alternative uses separate group rates.
fn people_for_rates(ng: usize, nc: usize, p: f64, baseline: f64, z: f64) -> Option<usize> {
    if ng == 0 || nc == 0 || p == baseline || !(0.0..=1.0).contains(&p) {
        return None;
    }
    let total = ng as f64 + nc as f64;
    let share = ng as f64 / total;
    let other = nc as f64 / total;
    let variance = |p: f64| p * (1.0 - p);
    let pooled = share * p + other * baseline;
    let null = variance(pooled) / (share * other);
    let alt = variance(p) / share + variance(baseline) / other;
    let size = ((z * null.sqrt() + Z_POWER_80 * alt.sqrt()) / (p - baseline)).powi(2);
    Some(size.max(MIN_GROUP as f64 / share.min(other)).ceil() as usize)
}

/// Plan for the harder feasible direction at the first fixed-family rejection threshold.
fn planned_people(ng: usize, nc: usize, baseline: f64, effect: f64, z: f64) -> Option<usize> {
    [baseline + effect, baseline - effect]
        .into_iter()
        .filter_map(|p| people_for_rates(ng, nc, p, baseline, z))
        .max()
}

// ---------------------------------------------------------------------------
// Stability
// ---------------------------------------------------------------------------

/// Does a difference repeat in both halves of the data without any channel contradicting it?
fn replicate(
    first: (Cells, Cells),
    second: (Cells, Cells),
    channels: &[(Cells, Cells)],
    p_value: f64,
    survives: bool,
) -> Stability {
    let halves = [first, second];
    let more_needed = halves
        .iter()
        .map(|(g, c)| missing_contrast_group(g) + missing_contrast_group(c))
        .sum();
    if more_needed > 0 {
        return Stability {
            status: ProofStatus::Pending,
            more_needed,
            first_half_pp: None,
            second_half_pp: None,
            channels_checked: 0,
            channels_agreeing: 0,
            label: None,
        };
    }
    let [a, b] = halves.map(|(g, c)| {
        stratified_diff(&g, &c).map_or((0.0, 1.0), |(d, v)| (d, two_sided_p(d / v.sqrt())))
    });
    let up = a.0 + b.0 > 0.0;
    let (mut checked, mut agreeing, mut contradicted) = (0, 0, false);
    for (g, c) in channels {
        if missing_contrast_group(g) + missing_contrast_group(c) > 0 {
            continue;
        }
        checked += 1;
        if let Some((d, v)) = stratified_diff(g, c) {
            if d != 0.0 && (d > 0.0) == up {
                agreeing += 1;
            } else if two_sided_p(d / v.sqrt()) <= LEVEL {
                contradicted = true;
            }
        }
    }
    let repeats = a.0 * b.0 > 0.0 && a.1 <= 0.10 && b.1 <= 0.10;
    Stability {
        status: ProofStatus::Ready,
        more_needed: 0,
        first_half_pp: Some(tidy(a.0 * 100.0)),
        second_half_pp: Some(tidy(b.0 * 100.0)),
        channels_checked: checked,
        channels_agreeing: agreeing,
        label: (p_value <= LEVEL).then_some(if survives && repeats && !contradicted {
            StabilityLabel::HoldsUp
        } else {
            StabilityLabel::NotStableYet
        }),
    }
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

pub(crate) fn valid_draw(offers: &[RecordOffer], synthetic: bool) -> bool {
    offers.iter().all(|o| {
        o.is_synthetic == synthetic
            && (o.arm != "random_holdout"
                || (o.propensity_score == 1.0 / TIERS as f64
                    && tier_index(o.discount_cents).is_some()))
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_proof(
    scope: &str,
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    is_mature: &dyn Fn(&RecordOffer) -> bool,
    bought_7d: &dyn Fn(&RecordOffer) -> bool,
    leaderboard: &[IntentSignalRow],
    steps: &[StepDropoffRow],
    randomization: CheckStatus,
) -> ProofReport {
    // Simulated and real people are never mixed: a batch holding both is refused outright.
    let synthetic = scope == "synthetic";
    let clean = valid_draw(offers, synthetic);
    let randomization = if clean {
        randomization
    } else {
        CheckStatus::Failed
    };

    let mut drawn: Vec<Person> = Vec::new();
    for o in offers {
        let Some(tier) = tier_index(o.discount_cents) else {
            continue;
        };
        if !clean || o.arm != "random_holdout" || o.offered_at > now_ms {
            continue;
        }
        let branch = o.answers.get(&0).map_or("", |&a| branch_key_for_q1(a));
        drawn.push(Person {
            tier,
            bought: bought_7d(o),
            answers: std::array::from_fn(|s| {
                o.answers
                    .get(&s)
                    .map_or(NONE, |&a| answer_col(s, branch, a))
            }),
            offer: o,
        });
    }
    let holdout: Vec<Person> = stable_order(drawn.len(), &|a, b| {
        let (a, b) = (drawn[a].offer, drawn[b].offer);
        (a.offered_at, &a.offer_id).cmp(&(b.offered_at, &b.offer_id))
    })
    .into_iter()
    .map(|i| drawn[i])
    .collect();
    // Maturity depends only on age, so the matured people are a prefix of the sorted list.
    let matured = holdout.partition_point(|p| is_mature(p.offer));
    let people = &holdout[..matured];
    let all = Table::new(people, &|_| true);

    // Leaderboard rows in quiz order, addressed by table column.
    let mut by_col: [Option<&IntentSignalRow>; ANSWERS] = [None; ANSWERS];
    for r in leaderboard {
        if let Some(slot) = by_col.get_mut(answer_col(r.step_index, &r.branch_key, r.answer_index))
        {
            *slot = Some(r);
        }
    }
    let mut rows: Vec<(usize, &IntentSignalRow)> = Vec::with_capacity(ANSWERS);
    for (col, r) in by_col.into_iter().enumerate() {
        if let Some(r) = r {
            rows.push((col, r));
        }
    }
    let mut labels = vec![String::new(); ANSWERS];
    let mut keys = [""; ANSWERS];
    for &(col, r) in &rows {
        labels[col] = format!("Q{} {}", r.step_index + 1, r.short_tag);
        if r.step_index == 1 {
            // Paths reuse the same words, so say which Q1 answer led here.
            let path = labels[(col - Q2_FIRST) / 4].trim_start_matches("Q1 ");
            if !path.is_empty() {
                labels[col] = format!("{} ({path})", labels[col]);
            }
        }
        keys[col] = &r.question_key;
    }

    let sources: std::collections::BTreeMap<_, _> = visits
        .iter()
        .filter(|v| v.is_synthetic == synthetic)
        .map(|v| {
            (
                v.visit_id.as_str(),
                v.utm_source
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("direct"),
            )
        })
        .collect();
    let mut channels = std::collections::BTreeMap::<_, Vec<usize>>::new();
    for (i, p) in people.iter().enumerate() {
        if let Some(&source) = sources.get(p.offer.visit_id.as_str()) {
            channels.entry(source).or_default().push(i);
        }
    }
    let channels: Vec<_> = channels
        .into_values()
        .filter(|v| v.len() >= 2 * MIN_GROUP)
        .collect();
    let (clock, answers) = answer_proofs(
        now_ms,
        &channels,
        &holdout,
        people,
        &all,
        &rows,
        &labels,
        randomization,
    );
    let discount_response = discount_responses(people, &all, &keys, &labels);
    let group_pricing = group_pricings(people, &keys);
    let (questions, shortest_quiz) = question_values(people, &all, &keys, steps);
    let combinations = combinations(people, &all, &labels, &channels);

    let mut report = ProofReport {
        randomization,
        randomization_reason: (randomization == CheckStatus::Failed).then(|| {
            if clean {
                "The sample ratio check failed for the arm or random discount split. Buying comparisons are unreliable."
            } else {
                "The scope, discount tier or random assignment probability is invalid. Buying comparisons are unreliable."
            }.to_string()
        }),
        min_sample: MIN_GROUP,
        clock,
        answers,
        discount_response,
        group_pricing,
        questions,
        shortest_quiz,
        combinations,
        findings: Vec::new(),
    };
    if randomization == CheckStatus::Passed {
        report.findings = findings(&report);
    } else if randomization == CheckStatus::Failed {
        // Answer verdicts and clock tallies already require a passing split. Preserve
        // descriptive estimates, but withdraw decisions based on a compromised draw.
        for d in report
            .discount_response
            .iter_mut()
            .filter_map(|d| d.result.as_mut())
        {
            d.need = DiscountNeed::NotClearYet;
            d.best_is_clear = false;
        }
        for g in report
            .group_pricing
            .iter_mut()
            .filter_map(|g| g.result.as_mut())
        {
            g.gain_is_clear = false;
        }
        for q in report
            .questions
            .iter_mut()
            .filter_map(|q| q.result.as_mut())
        {
            q.verdict = QuestionVerdict::NotClearYet;
        }
        report.shortest_quiz.result = None;
        report.combinations.survived = 0;
        report.combinations.top.clear();
    }
    report
}

struct Pace {
    /// When each holdout person who answered this question was offered a price, oldest first.
    offered: Vec<i64>,
    per_day: f64,
}

impl Pace {
    fn new(holdout: &[Person], now_ms: i64, saw: &dyn Fn(&Person) -> bool) -> Self {
        let mut offered: Vec<i64> = holdout
            .iter()
            .filter(|p| saw(p))
            .map(|p| p.offer.offered_at)
            .collect();
        offered.sort_unstable();
        let since = now_ms.saturating_sub(RATE_WINDOW_DAYS * ONE_DAY_MS);
        let recent = offered.iter().filter(|&&t| t >= since).count();
        let earliest = holdout
            .iter()
            .map(|p| p.offer.offered_at)
            .min()
            .unwrap_or(now_ms);
        let collecting = now_ms.saturating_sub(earliest) as f64;
        let days = (collecting / ONE_DAY_MS as f64).clamp(1.0, RATE_WINDOW_DAYS as f64);
        Pace {
            offered,
            per_day: recent as f64 / days,
        }
    }

    /// When the `target`-th person's 7 days are up, at the recent pace.
    fn matured_at(&self, target: usize, now_ms: i64) -> Option<i64> {
        let offered_at = match self.offered.get(target.saturating_sub(1)) {
            Some(&t) => t,
            None if self.per_day > 0.0 => {
                let wait = (target - self.offered.len()) as f64 / self.per_day;
                if !wait.is_finite() || wait > 3650.0 {
                    return None;
                }
                now_ms.saturating_add((wait * ONE_DAY_MS as f64) as i64)
            }
            None => return None,
        };
        Some(offered_at.saturating_add(SEVEN_DAYS_MS))
    }
}

#[allow(clippy::too_many_arguments)]
fn answer_proofs(
    now_ms: i64,
    channels: &[Vec<usize>],
    holdout: &[Person],
    people: &[Person],
    all: &Table,
    rows: &[(usize, &IntentSignalRow)],
    labels: &[String],
    randomization: CheckStatus,
) -> (ProofClock, Vec<AnswerProof>) {
    let n = people.len();

    let halves = [0, 1].map(|half| Table::new(people, &|i| usize::from(i >= n / 2) == half));

    let channels: Vec<_> = channels
        .iter()
        .map(|indices| {
            let mut table = Table([Cells::default(); ANSWERS]);
            for &i in indices {
                table.count(&people[i]);
            }
            table
        })
        .collect();

    let paces: Vec<Pace> = (0..ANSWERS / 4)
        .map(|block| {
            Pace::new(holdout, now_ms, &|p| {
                p.answers.iter().any(|&c| c < ANSWERS && c / 4 == block)
            })
        })
        .collect();

    // The leaderboard has a lower sample gate. Keep all 40 hypotheses here and
    // assign p = 1 to any that lack the required support in the proof cohort.
    let mut p_values = [1.0; ANSWERS];
    for &(col, row) in rows {
        let (g, c) = all.split(col);
        if missing_contrast_group(&g) + missing_contrast_group(&c) == 0 {
            p_values[col] = probability(row.p_value);
        }
    }
    let q_values = benjamini_hochberg(&p_values);

    // This planning threshold stays fixed as discoveries arrive.
    let z = z_for(LEVEL / ANSWERS as f64);
    let bought = people.iter().filter(|p| p.bought).count();
    let rate = (bought as f64 + 1.0) / (n as f64 + 2.0);

    let mut progress_sum = [0.0_f64; 2]; // [all, core]
    let mut core_total = 0_usize;
    let mut latest: [Option<i64>; 2] = [Some(now_ms); 2];
    let mut settled_count = 0;
    let mut tally = [0_usize; 3];
    let mut out = Vec::with_capacity(rows.len());

    for &(col, r) in rows {
        let (grp, rest) = all.split(col);
        let (ng, nc) = (people_in(&grp), people_in(&rest));
        let more_needed = missing_contrast_group(&grp) + missing_contrast_group(&rest);
        let ready = more_needed == 0;

        let planned =
            planned_people(ng, nc, rate, PLANNED_EFFECT, z).map(|t| t.max(ng + nc + more_needed));
        let range = ready.then(|| look_every_day(&grp, &rest)).flatten();
        let daily = range.map_or(1.0, |x| x.0);
        let survives = ready && randomization == CheckStatus::Passed && q_values[col] <= LEVEL;
        let proven = survives && daily <= LEVEL;
        let full = planned.is_some_and(|t| ng + nc >= t);
        let settled = proven || (ready && full);
        let progress = if settled {
            1.0
        } else {
            planned.map_or(0.0, |t| ((ng + nc) as f64 / t.max(1) as f64).min(1.0))
        };
        let expected = if settled {
            Some(now_ms)
        } else {
            planned.and_then(|t| paces[col / 4].matured_at(t, now_ms))
        };
        let core = r.step_index != 1;
        core_total += usize::from(core);
        for i in 0..=usize::from(core) {
            progress_sum[i] += progress;
            latest[i] = latest[i].zip(expected).map(|(a, b)| a.max(b));
        }
        settled_count += usize::from(settled);

        let result = ready.then(|| {
            let verdict = if proven {
                Verdict::Proven
            } else if survives {
                Verdict::Likely
            } else if r.p_value <= LEVEL {
                Verdict::CouldBeLuck
            } else if settled
                && r.ci_low_pp > -PLANNED_EFFECT * 100.0
                && r.ci_high_pp < PLANNED_EFFECT * 100.0
            {
                Verdict::NoLargeDifference
            } else {
                Verdict::NoDifferenceYet
            };
            match verdict {
                Verdict::Proven => tally[0] += 1,
                Verdict::Likely => tally[1] += 1,
                Verdict::CouldBeLuck => tally[2] += 1,
                Verdict::NoLargeDifference | Verdict::NoDifferenceYet => {}
            }
            let [a, b] = [halves[0].split(col), halves[1].split(col)];
            let by_channel: Vec<(Cells, Cells)> = channels.iter().map(|t| t.split(col)).collect();
            let early = missing_contrast_group(&a.0) + missing_contrast_group(&a.1) == 0
                && stratified_diff(&a.0, &a.1)
                    .is_some_and(|(d, v)| two_sided_p(d / v.sqrt()) <= LEVEL);
            AnswerProofResult {
                lift_pp: tidy(r.lift_pp),
                ci_low_pp: tidy(r.ci_low_pp),
                ci_high_pp: tidy(r.ci_high_pp),
                p_value: probability(r.p_value),
                q_value: probability(q_values[col]),
                verdict,
                daily_q_value: probability(daily),
                daily_low_pp: range.map(|(_, low, _)| low.max(-1.0) * 100.0),
                daily_high_pp: range.map(|(_, _, high)| high.min(1.0) * 100.0),
                faded: early && !survives,
                settled,
                progress_pct: tidy(progress * 100.0),
                more_people: if settled {
                    0
                } else {
                    planned.map_or(0, |t| t.saturating_sub(ng + nc))
                },
                expected_at: expected.filter(|_| !settled).map(iso_utc),
                more_people_at_current_effect: if r.lift_pp.abs() < 1.0 {
                    None
                } else if proven {
                    Some(0)
                } else {
                    let p = stratified_mover_wilson(&grp).0;
                    let baseline = stratified_mover_wilson(&rest).0;
                    people_for_rates(ng, nc, p, baseline, z).map(|t| t.saturating_sub(ng + nc))
                },
                stability: replicate(a, b, &by_channel, r.p_value, survives),
            }
        });
        out.push(AnswerProof {
            question_key: r.question_key.clone(),
            branch_key: r.branch_key.clone(),
            answer_index: r.answer_index,
            subject: labels[col].clone(),
            used_for_pricing: PRICING_STEPS.contains(&r.step_index),
            status: status_of(more_needed),
            n: ng,
            more_needed,
            result,
        });
    }

    let more_needed = missing(&[n]);
    let share = |sum: f64, total: usize| tidy(sum / total.max(1) as f64 * 100.0);
    let date = |when: Option<i64>| when.map(iso_utc);
    let result = (more_needed == 0).then(|| ProofClockResult {
        percent: share(progress_sum[1], core_total),
        expected_at: date(latest[1]),
        with_q2_percent: share(progress_sum[0], out.len()),
        with_q2_expected_at: date(latest[0]),
        answers_total: out.len(),
        answers_settled: settled_count,
        proven: tally[0],
        likely: tally[1],
        could_be_luck: tally[2],
        holdout_people_per_day: tidy(Pace::new(holdout, now_ms, &|_| true).per_day),
        waiting_to_mature: holdout.len().saturating_sub(n),
        planned_effect_pp: PLANNED_EFFECT * 100.0,
    });
    let clock = ProofClock {
        status: status_of(more_needed),
        n,
        more_needed,
        result,
    };
    (clock, out)
}

/// Profit and a bounded-outcome variance proxy per offer. The proxy remains
/// positive even when every observed offer has the same outcome.
fn profit(cells: &Cells, tier: usize) -> (f64, f64) {
    let margin = (TEST_PRICE_CENTS - DISCOUNT_TIERS_CENTS[tier] - ESTIMATED_COGS_CENTS) as f64;
    let (k, n) = cells[tier];
    if n == 0 {
        return (0.0, 0.0);
    }
    let p = k as f64 / n as f64;
    (p * margin, 0.25 / n as f64 * margin * margin)
}

/// Most profitable price. Every offered tier already clears the net margin floor.
fn best_tier(cells: &Cells) -> usize {
    (1..TIERS).fold(0, |best, t| {
        if profit(cells, t).0 > profit(cells, best).0 {
            t
        } else {
            best
        }
    })
}

fn discount_responses(
    people: &[Person],
    all: &Table,
    keys: &[&str; ANSWERS],
    labels: &[String],
) -> Vec<DiscountResponse> {
    let mut everyone = Cells::default();
    for p in people {
        add(&mut everyone[p.tier], p.bought);
    }
    let usual_rate = everyone[0].0 as f64 / everyone[0].1.max(1) as f64;
    let last = TIERS - 1;
    let rate = |(k, n): Cell| k as f64 / n.max(1) as f64;

    let cols: Vec<usize> = PRICING_STEPS.into_iter().flat_map(step_cols).collect();
    let ready = |cells: &Cells| missing_cells(cells) == 0;
    let p_values: Vec<f64> = cols
        .iter()
        .map(|&c| &all.0[c])
        .filter(|c| ready(c))
        .map(|c| {
            stratified_diff(&c[last..], &c[..1]).map_or(1.0, |(d, v)| two_sided_p(d / v.sqrt()))
        })
        .collect();
    let mut q_values = benjamini_hochberg(&p_values).into_iter();
    // Simultaneous across all segments and ordered price comparisons, including
    // the data-selected winner. The samples for distinct tiers are independent.
    let comparisons = (cols.len() * TIERS * (TIERS - 1)) as f64;
    let critical = (2.0 * (comparisons / LEVEL).ln()).sqrt();

    cols.iter()
        .map(|&col| {
            let cells = &all.0[col];
            let more_needed = missing_cells(cells);
            let result = ready(cells).then(|| {
                let q_value = q_values.next().unwrap_or(1.0);
                let (uplift, low, high) = mover_diff_pp(
                    stratified_mover_wilson(&cells[last..]),
                    stratified_mover_wilson(&cells[..1]),
                );
                let best = best_tier(cells);
                let (top, top_var) = profit(cells, best);
                let best_is_clear = (0..TIERS).filter(|&t| t != best).all(|t| {
                    let (other, var) = profit(cells, t);
                    top - other > critical * (top_var + var).sqrt()
                });
                let need = if !best_is_clear {
                    DiscountNeed::NotClearYet
                } else if q_value <= LEVEL && uplift > 0.0 {
                    if best > 0 {
                        DiscountNeed::NeedsDiscount
                    } else {
                        DiscountNeed::LiftNotWorthIt
                    }
                } else if high >= PLANNED_EFFECT * 100.0 {
                    DiscountNeed::NotClearYet
                } else if rate(cells[0]) >= usual_rate {
                    DiscountNeed::BuysAnyway
                } else {
                    DiscountNeed::RarelyBuys
                };
                DiscountResponseResult {
                    buy_rate_300: rate(cells[0]),
                    buy_rate_600: rate(cells[1]),
                    buy_rate_1000: rate(cells[last]),
                    uplift_pp: tidy(uplift),
                    ci_low_pp: tidy(low),
                    ci_high_pp: tidy(high),
                    q_value: probability(q_value),
                    need,
                    best_discount_cents: DISCOUNT_TIERS_CENTS[best],
                    best_is_clear,
                }
            });
            DiscountResponse {
                question_key: keys[col].to_string(),
                answer_index: col % 4,
                subject: labels[col].clone(),
                status: status_of(more_needed),
                n: people_in(cells),
                more_needed,
                result,
            }
        })
        .collect()
}

fn group_pricings(people: &[Person], keys: &[&str; ANSWERS]) -> Vec<GroupPricing> {
    let folds = [0, 1].map(|fold| Table::new(people, &|i| i % 2 == fold));
    PRICING_STEPS
        .into_iter()
        .map(|step| {
            let cols = step_cols(step);
            let mut more_needed = 0;
            for t in &folds {
                for c in cols.clone() {
                    more_needed += missing_cells(&t.0[c]);
                }
            }
            let result = (more_needed == 0).then(|| {
                let (mut one, mut gain, mut half) = (0.0, 0.0, 0.0);
                // Each scoring fold is independent of its own selection fold.
                // Cover both directions and both folds for every pricing question.
                // The two estimates share data, so average their bounds, not variances.
                let critical = (2.0 * (4.0 * PRICING_STEPS.len() as f64 / LEVEL).ln()).sqrt();
                for (pick, score) in [(&folds[0], &folds[1]), (&folds[1], &folds[0])] {
                    let mut var = 0.0;
                    let mut total = Cells::default();
                    for c in cols.clone() {
                        merge(&mut total, &pick.0[c]);
                    }
                    let single = best_tier(&total);
                    let scored: usize = cols.clone().map(|c| people_in(&score.0[c])).sum();
                    for c in cols.clone() {
                        let share = people_in(&score.0[c]) as f64 / scored as f64;
                        let base = profit(&score.0[c], single);
                        one += share * base.0 / 2.0;
                        let own = best_tier(&pick.0[c]);
                        if own != single {
                            let best = profit(&score.0[c], own);
                            gain += share * (best.0 - base.0) / 2.0;
                            var += share.powi(2) * (best.1 + base.1);
                        }
                    }
                    half += critical * var.sqrt() / 2.0;
                }
                GroupPricingResult {
                    one_price_cents_per_100_offers: tidy(one * 100.0),
                    by_group_cents_per_100_offers: tidy((one + gain) * 100.0),
                    gain_cents_per_100_offers: tidy(gain * 100.0),
                    ci_low_cents: tidy((gain - half) * 100.0),
                    ci_high_cents: tidy((gain + half) * 100.0),
                    gain_is_clear: gain > half,
                }
            });
            GroupPricing {
                question_key: question_key(keys, step),
                status: status_of(more_needed),
                n: cols
                    .map(|c| people_in(&folds[0].0[c]) + people_in(&folds[1].0[c]))
                    .sum(),
                more_needed,
                result,
            }
        })
        .collect()
}

/// One key per quiz step; the four Q2 follow-ups count as one question.
fn question_key(keys: &[&str; ANSWERS], step: usize) -> String {
    if step == 1 {
        "q2".to_string()
    } else {
        keys[step_cols(step).start].to_string()
    }
}

// ---------------------------------------------------------------------------
// Question value: cross-validated ridge regression on answer indicators
// ---------------------------------------------------------------------------

/// Intercept, price tiers, then one indicator per answer.
const DIM: usize = 1 + TIERS + ANSWERS;
const FULL: usize = (1 << TOTAL_QUIZ_STEPS) - 1;

struct Gram {
    xx: Vec<f64>,
    xy: [f64; DIM],
    yy: f64,
}

fn features(p: &Person) -> [usize; 2 + TOTAL_QUIZ_STEPS] {
    std::array::from_fn(|i| match i {
        0 => 0,
        1 => 1 + p.tier,
        _ => p.answers[i - 2].saturating_add(1 + TIERS),
    })
}

/// Which model columns a set of questions uses. Bit `s` is quiz step `s`.
fn model_cols(mask: usize) -> Vec<usize> {
    let asked = (0..TOTAL_QUIZ_STEPS).filter(|s| mask >> s & 1 == 1);
    (0..=TIERS)
        .chain(asked.flat_map(|s| step_cols(s).map(|c| c + 1 + TIERS)))
        .collect()
}

struct FitScratch {
    a: Vec<f64>,
    b: Vec<f64>,
    l: Vec<f64>,
    y: Vec<f64>,
    x: Vec<f64>,
}

impl FitScratch {
    fn new() -> Self {
        FitScratch {
            a: Vec::with_capacity(DIM * DIM),
            b: Vec::with_capacity(DIM),
            l: Vec::with_capacity(DIM * DIM),
            y: Vec::with_capacity(DIM),
            x: Vec::with_capacity(DIM),
        }
    }
}

struct CrossValidation {
    grams: Vec<Gram>,
    total: Gram,
    scratch: std::cell::RefCell<FitScratch>,
}

impl CrossValidation {
    fn new(people: &[Person]) -> Self {
        let empty = || Gram {
            xx: vec![0.0; DIM * DIM],
            xy: [0.0; DIM],
            yy: 0.0,
        };
        let mut cv = CrossValidation {
            grams: (0..FOLDS).map(|_| empty()).collect(),
            total: empty(),
            scratch: std::cell::RefCell::new(FitScratch::new()),
        };
        for (i, p) in people.iter().enumerate() {
            let f = features(p);
            let y = f64::from(u8::from(p.bought));
            for g in [&mut cv.grams[i % FOLDS], &mut cv.total] {
                g.yy += y;
                for &a in f.iter().filter(|&&a| a < DIM) {
                    g.xy[a] += y;
                    for &b in f.iter().filter(|&&b| b < DIM) {
                        g.xx[a * DIM + b] += 1.0;
                    }
                }
            }
        }
        cv
    }

    /// Weights trained without each fold, and the squared error on the people left out.
    fn fit(&self, mask: usize) -> Option<(Vec<[f64; DIM]>, f64)> {
        let cols = model_cols(mask);
        let dim = cols.len();
        let mut s = self.scratch.borrow_mut();
        s.a.clear();
        s.a.resize(dim * dim, 0.0);
        s.b.clear();
        s.b.resize(dim, 0.0);
        s.l.clear();
        s.l.resize(dim * dim, 0.0);
        s.y.clear();
        s.y.resize(dim, 0.0);
        s.x.clear();
        s.x.resize(dim, 0.0);
        let FitScratch { a, b, l, y, x } = &mut *s;

        let mut weights = Vec::with_capacity(FOLDS);
        let mut error = 0.0;
        for fold in &self.grams {
            for (i, &ci) in cols.iter().enumerate() {
                b[i] = self.total.xy[ci] - fold.xy[ci];
                for (j, &cj) in cols.iter().enumerate() {
                    a[i * dim + j] = self.total.xx[ci * DIM + cj] - fold.xx[ci * DIM + cj];
                }
                // An answer needs MIN_GROUP people before it outweighs the average.
                a[i * dim + i] += if i == 0 { 1e-6 } else { MIN_GROUP as f64 };
            }
            if !cholesky_solve_in_place(dim, &a[..], &b[..], l, y, x) {
                return None;
            }
            let mut w = [0.0; DIM];
            error += fold.yy;
            for (i, &ci) in cols.iter().enumerate() {
                w[ci] = x[i];
                let fitted: f64 = cols
                    .iter()
                    .zip(x.iter())
                    .map(|(&cj, &xj)| fold.xx[ci * DIM + cj] * xj)
                    .sum();
                error += x[i] * (fitted - 2.0 * fold.xy[ci]);
            }
            weights.push(w);
        }
        Some((weights, error))
    }

    /// How strongly two four-answer questions move together (bias-corrected Cramer's V).
    fn similarity(&self, a: usize, b: usize) -> f64 {
        let at = |i: usize, j: usize| self.total.xx[(i + 1 + TIERS) * DIM + j + 1 + TIERS];
        let (rows, cols) = (step_cols(a), step_cols(b));
        let row = |i| cols.clone().map(|j| at(i, j)).sum::<f64>();
        let col = |j| rows.clone().map(|i| at(i, j)).sum::<f64>();
        let n: f64 = rows.clone().map(row).sum();
        let r = rows.clone().filter(|&i| row(i) > 0.0).count() as f64;
        let c = cols.clone().filter(|&j| col(j) > 0.0).count() as f64;
        if n <= r.max(c) || r.min(c) < 2.0 {
            return 0.0;
        }
        let mut chi2 = 0.0;
        for i in rows.clone() {
            for j in cols.clone() {
                let expected = row(i) * col(j) / n;
                if expected > 0.0 {
                    chi2 += (at(i, j) - expected).powi(2) / expected;
                }
            }
        }
        let adjusted_dim = |d: f64| d - 1.0 - (d - 1.0).powi(2) / (n - 1.0);
        let phi2 = (chi2 / n - (r - 1.0) * (c - 1.0) / (n - 1.0)).max(0.0);
        let denom = adjusted_dim(r).min(adjusted_dim(c));
        if denom <= 1e-12 {
            return 0.0;
        }
        (phi2 / denom).sqrt().min(1.0)
    }
}

/// Paired excess squared errors on held-out people.
fn extra_error(people: &[Person], worse: &[[f64; DIM]], better: &[[f64; DIM]]) -> Vec<f64> {
    people
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let f = features(p);
            let y = f64::from(u8::from(p.bought));
            let miss = |w: &[[f64; DIM]]| {
                let guess: f64 = f.iter().filter_map(|&c| w[i % FOLDS].get(c)).sum();
                (y - guess).powi(2)
            };
            miss(worse) - miss(better)
        })
        .collect()
}

/// Approximate standard error of a total, conditional on the fitted models.
/// Overlapping training sets make these cross-validation diagnostics exploratory.
fn total_se(errors: &[f64]) -> f64 {
    let n = errors.len() as f64;
    if n < 2.0 {
        return 0.0;
    }
    let mean = errors.iter().sum::<f64>() / n;
    (errors.iter().map(|x| (x - mean).powi(2)).sum::<f64>() * n / (n - 1.0)).sqrt()
}

fn question_values(
    people: &[Person],
    all: &Table,
    keys: &[&str; ANSWERS],
    steps: &[StepDropoffRow],
) -> (Vec<QuestionValue>, ShortestQuiz) {
    let answered = |step: usize| step_cols(step).map(|c| people_in(&all.0[c]));
    let more: [usize; TOTAL_QUIZ_STEPS] =
        std::array::from_fn(|s| answered(s).map(|n| missing(&[n])).sum());
    let quiz_more: usize = more.iter().sum();
    // Every share compares against the full quiz, so all questions must be ready for any share.
    let cv = (quiz_more == 0).then(|| CrossValidation::new(people));
    let fits = cv.as_ref().and_then(|cv| Some((cv.fit(0)?, cv.fit(FULL)?)));
    let gains = fits
        .as_ref()
        .map_or_else(Vec::new, |((base, _), (full, _))| {
            extra_error(people, base, full)
        });
    let total = gains.iter().sum::<f64>();
    let signal = (total > 1.96 * total_se(&gains)).then_some(total);

    // (extra error, standard error, p) when each question is dropped. Q2 depends on Q1.
    let without = |step: usize| FULL & !(1 << step) & if step == 0 { !2 } else { !0 };
    let dropped: Vec<(f64, f64, f64)> = (0..TOTAL_QUIZ_STEPS)
        .map(|step| {
            let fitted = signal.and(cv.as_ref()).and_then(|cv| cv.fit(without(step)));
            match (fitted, &fits) {
                (Some((less, _)), Some((_, (full, _)))) => {
                    let mut errors = extra_error(people, &less, full);
                    let sum = errors.iter().sum::<f64>();
                    let se = total_se(&errors);
                    // Delta method for a ratio of paired totals. Its denominator
                    // is estimated on the very same people as its numerator.
                    if total.abs() > 1e-12 {
                        for (e, gain) in errors.iter_mut().zip(&gains) {
                            *e -= sum / total * gain;
                        }
                    }
                    let p = two_sided_p(sum / se.max(1e-12)) / 2.0;
                    (sum, total_se(&errors), if sum > 0.0 { p } else { 1.0 - p })
                }
                _ => (0.0, 0.0, 1.0),
            }
        })
        .collect();
    let q_values = benjamini_hochberg(&dropped.iter().map(|d| d.2).collect::<Vec<_>>());

    let mut reached = [0_usize; TOTAL_QUIZ_STEPS];
    let mut lost = [0_usize; TOTAL_QUIZ_STEPS];
    for s in steps.iter().filter(|s| s.step_index < TOTAL_QUIZ_STEPS) {
        reached[s.step_index] += s.answered + s.dropped;
        lost[s.step_index] += s.dropped;
    }

    let base_error = fits.as_ref().map_or(0.0, |((_, e), _)| *e);
    let kept = |cv: &CrossValidation, mask: usize| {
        cv.fit(mask).map_or(0.0, |(_, error)| base_error - error)
    };

    let questions = (0..TOTAL_QUIZ_STEPS)
        .map(|step| {
            let result = cv.as_ref().map(|cv| {
                let (sum, se, _) = dropped[step];
                let pct = |x: f64| signal.map(|s| tidy(x / s * 100.0));
                let unique_high_pct = pct(sum + 1.96 * se);
                let alone = if step == 1 {
                    kept(cv, 3) - kept(cv, 1)
                } else {
                    kept(cv, 1 << step)
                };
                let similar = (0..TOTAL_QUIZ_STEPS)
                    .filter(|&o| step != 1 && o != 1 && o != step)
                    .map(|o| (o, cv.similarity(step, o)))
                    .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(&a.0)));
                let others = |v: &[usize]| v.iter().sum::<usize>().saturating_sub(v[step]);
                let loss = wilson_95(lost[step], reached[step]).filter(|w| w.n >= MIN_GROUP);
                let loses_more_than_others = loss.as_ref().is_some_and(|w| {
                    others(&reached) >= MIN_GROUP
                        && w.low > others(&lost) as f64 / others(&reached) as f64
                });
                let q_value = q_values.get(step).copied().unwrap_or(1.0);
                let verdict = match (q_value <= LEVEL, unique_high_pct) {
                    (true, _) if loses_more_than_others => QuestionVerdict::Shorten,
                    (true, _) => QuestionVerdict::Keep,
                    (false, Some(high)) if high < SMALL_SHARE_PCT => {
                        if PRICING_STEPS.contains(&step) {
                            QuestionVerdict::KeptForPricing
                        } else {
                            QuestionVerdict::CandidateToCut
                        }
                    }
                    _ => QuestionVerdict::NotClearYet,
                };
                QuestionValueResult {
                    unique_share_pct: pct(sum),
                    unique_low_pct: pct(sum - 1.96 * se),
                    unique_high_pct,
                    alone_share_pct: pct(alone),
                    q_value: probability(q_value),
                    most_similar_question: similar.map(|(o, _)| question_key(keys, o)),
                    similarity_pct: similar.map(|(_, v)| tidy(v * 100.0)),
                    lost_pct: loss.map(|w| tidy(w.rate * 100.0)),
                    loses_more_than_others,
                    verdict,
                }
            });
            QuestionValue {
                question_key: question_key(keys, step),
                used_for_pricing: PRICING_STEPS.contains(&step),
                status: status_of(quiz_more),
                n: answered(step).sum(),
                more_needed: if more[step] > 0 {
                    more[step]
                } else {
                    quiz_more
                },
                people_reached: reached[step],
                people_lost: lost[step],
                result,
            }
        })
        .collect();

    // Every quiz that could be asked (Q2 only after Q1): fewest questions, then most signal.
    let result = signal.zip(cv.as_ref()).and_then(|(signal, cv)| {
        let threshold = signal * SIGNAL_KEPT_PCT / 100.0;
        for k in 1..=TOTAL_QUIZ_STEPS {
            let mut best_for_k: Option<(usize, f64)> = None;
            for m in 1..=FULL {
                if m.count_ones() as usize == k && m & 3 != 2 {
                    let k_val = if m == FULL { signal } else { kept(cv, m) };
                    if k_val >= threshold {
                        match best_for_k {
                            None => best_for_k = Some((m, k_val)),
                            Some((_, best_val)) => {
                                if k_val > best_val {
                                    best_for_k = Some((m, k_val));
                                }
                            }
                        }
                    }
                }
            }
            if let Some((mask, k_val)) = best_for_k {
                return Some(ShortestQuizResult {
                    question_keys: (0..TOTAL_QUIZ_STEPS)
                        .filter(|s| mask >> s & 1 == 1)
                        .map(|s| question_key(keys, s))
                        .collect(),
                    signal_kept_pct: tidy((k_val / signal * 100.0).min(100.0)),
                });
            }
        }
        None
    });
    let shortest = ShortestQuiz {
        status: status_of(quiz_more),
        n: people.len(),
        more_needed: quiz_more,
        target_pct: SIGNAL_KEPT_PCT,
        result,
    };
    (questions, shortest)
}

// ---------------------------------------------------------------------------
// Two-answer combinations
// ---------------------------------------------------------------------------

/// Buying for every pair of answers from two different core questions, plus everyone's total.
fn pair_table(people: &[Person]) -> (Vec<Cells>, Cells) {
    let mut pairs = vec![Cells::default(); ANSWERS * ANSWERS];
    let mut total = Cells::default();
    for p in people {
        add(&mut total[p.tier], p.bought);
        for (i, &a) in p.answers.iter().enumerate() {
            for &b in &p.answers[i + 1..] {
                if a < ANSWERS && b < ANSWERS {
                    add(&mut pairs[a * ANSWERS + b][p.tier], p.bought);
                }
            }
        }
    }
    (pairs, total)
}

fn combinations(
    people: &[Person],
    all: &Table,
    labels: &[String],
    channels: &[Vec<usize>],
) -> Combinations {
    let whole = pair_table(people);
    let split = |(pairs, total): &(Vec<Cells>, Cells), at: usize| -> (Cells, Cells) {
        (pairs[at], minus(total, &pairs[at]))
    };
    // Q2 answers belong to one Q1 path each, so their pairs are too thin to test fairly.
    let core = |c: usize| !(Q2_FIRST..Q3_FIRST).contains(&c);
    let mut fewest_missing = 3 * MIN_GROUP;
    let mut tested: Vec<(usize, f64, f64, f64)> = Vec::new(); // (pair, lift, variance, p)
    for at in (0..whole.0.len()).filter(|&at| {
        core(at / ANSWERS) && core(at % ANSWERS) && at / ANSWERS / 4 < at % ANSWERS / 4
    }) {
        let (grp, rest) = split(&whole, at);
        // The pair must differ from everyone else and from people who gave only one of its answers.
        let only = |col: usize| minus(&all.0[col], &grp);
        let against = [rest, only(at / ANSWERS), only(at % ANSWERS)];
        // Everyone in the last two groups is also in the first.
        let short = missing_contrast_group(&grp)
            + missing_contrast_group(&against[1])
            + missing_contrast_group(&against[2]);
        fewest_missing = fewest_missing.min(short);
        if short > 0 {
            continue;
        }
        let Some((lift, var, _)) = bounded_contrast(&grp, &rest, 0.0) else {
            continue;
        };
        // Weakest of the three comparisons, all pointing the same way.
        let p = against
            .iter()
            .map(|other| match bounded_contrast(&grp, other, 0.0) {
                Some((d, v, _)) if d * lift > 0.0 => {
                    probability(2.0 * (-d.powi(2) / (2.0 * v)).exp())
                }
                _ => 1.0,
            })
            .fold(0.0, f64::max);
        tested.push((at, lift, var, p));
    }
    // Simultaneous over all 15 question pairs and 16 answer combinations.
    // Selection of the top five or overlap between pairs cannot narrow the bounds.
    let family = ((TOTAL_QUIZ_STEPS - 1) * (TOTAL_QUIZ_STEPS - 2) / 2 * 16) as f64;
    let q_values: Vec<_> = tested.iter().map(|t| probability(family * t.3)).collect();
    let survived = q_values.iter().filter(|&&q| q <= LEVEL).count();
    let z = (2.0 * (2.0 * family / LEVEL).ln()).sqrt();

    let mut ranked = stable_order(tested.len(), &|a, b| {
        let (a, b) = (&tested[a], &tested[b]);
        a.3.total_cmp(&b.3)
            .then(b.1.abs().total_cmp(&a.1.abs()))
            .then(a.0.cmp(&b.0))
    });
    ranked.truncate(TOP_COMBINATIONS);

    let (first, second) = people.split_at(people.len() / 2);
    let halves = [first, second].map(|h| {
        if ranked.is_empty() {
            None
        } else {
            Some(pair_table(h))
        }
    });
    let single = |col: usize| {
        let (grp, rest) = all.split(col);
        stratified_diff(&grp, &rest).map_or(0.0, |(d, _)| d)
    };
    let half_split = |i: usize, at: usize| {
        halves[i]
            .as_ref()
            .map_or_else(Default::default, |t| split(t, at))
    };
    let top = ranked
        .into_iter()
        .map(|i| {
            let ((at, lift, var, p), q) = (tested[i], q_values[i]);
            let (a, b) = (at / ANSWERS, at % ANSWERS);
            let (one, two) = (single(a), single(b));
            let half = z * var.sqrt();
            let survives = q <= LEVEL;
            let by_channel: Vec<_> = channels
                .iter()
                .map(|indices| {
                    let (mut group, mut rest) = (Cells::default(), Cells::default());
                    for &i in indices {
                        let p = &people[i];
                        let target = if p.answers.contains(&a) && p.answers.contains(&b) {
                            &mut group
                        } else {
                            &mut rest
                        };
                        add(&mut target[p.tier], p.bought);
                    }
                    (group, rest)
                })
                .collect();
            Combination {
                subject: format!("{} + {}", labels[a], labels[b]),
                n: people_in(&whole.0[at]),
                lift_pp: tidy(lift * 100.0),
                ci_low_pp: tidy((lift - half).max(-1.0) * 100.0),
                ci_high_pp: tidy((lift + half).min(1.0) * 100.0),
                best_single_pp: tidy(if one.abs() >= two.abs() { one } else { two } * 100.0),
                q_value: probability(q),
                survives,
                stability: replicate(
                    half_split(0, at),
                    half_split(1, at),
                    &by_channel,
                    p,
                    survives,
                ),
            }
        })
        .collect();
    let more_needed = fewest_missing;
    Combinations {
        status: status_of(more_needed),
        n: people.len(),
        more_needed,
        tested: tested.len(),
        survived,
        top,
    }
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/// Only what passed its own check, strongest evidence first, then by kind, then by size.
fn findings(r: &ProofReport) -> Vec<Finding> {
    let mut out: Vec<Finding> = Vec::new();
    let mut push = |kind, subject: &str, effect: f64, unit: &str, strength, n, stability| {
        out.push(Finding {
            kind,
            subject: subject.to_string(),
            effect,
            unit: unit.to_string(),
            strength,
            n,
            stability,
        });
    };
    for a in &r.answers {
        let Some(res) = &a.result else { continue };
        let strength = match res.verdict {
            Verdict::Proven => Strength::Proven,
            Verdict::Likely => Strength::Likely,
            Verdict::CouldBeLuck | Verdict::NoLargeDifference | Verdict::NoDifferenceYet => {
                continue
            }
        };
        push(
            FindingKind::AnswerPredictsBuying,
            &a.subject,
            res.lift_pp,
            "pp",
            strength,
            a.n,
            res.stability.label,
        );
    }
    for d in &r.discount_response {
        if let Some(res) = &d.result {
            if res.best_is_clear && res.need == DiscountNeed::NeedsDiscount {
                push(
                    FindingKind::NeedsDiscount,
                    &d.subject,
                    res.uplift_pp,
                    "pp",
                    Strength::Likely,
                    d.n,
                    None,
                );
            }
        }
    }
    for g in &r.group_pricing {
        if let Some(res) = g.result.as_ref().filter(|res| res.gain_is_clear) {
            push(
                FindingKind::GroupPricingGain,
                &g.question_key,
                res.gain_cents_per_100_offers,
                "cents_per_100_offers",
                Strength::Suggestive,
                g.n,
                None,
            );
        }
    }
    // Pairs are exploratory. Their two half-sample checks compare with everyone
    // else, so they do not independently confirm both single-answer contrasts.
    for q in &r.questions {
        let Some(res) = &q.result else { continue };
        let Some(share) = res.unique_share_pct else {
            continue;
        };
        let (kind, strength) = match res.verdict {
            QuestionVerdict::Keep | QuestionVerdict::Shorten => {
                (FindingKind::QuestionWorthKeeping, Strength::Suggestive)
            }
            QuestionVerdict::CandidateToCut => (FindingKind::QuestionToCut, Strength::Suggestive),
            QuestionVerdict::KeptForPricing | QuestionVerdict::NotClearYet => continue,
        };
        push(
            kind,
            &q.question_key,
            share.max(0.0),
            "pct_of_signal",
            strength,
            q.n,
            None,
        );
    }
    if let Some(res) = &r.shortest_quiz.result {
        push(
            FindingKind::ShortestQuiz,
            &res.question_keys.join(" + "),
            res.signal_kept_pct,
            "pct_of_signal",
            Strength::Suggestive,
            r.shortest_quiz.n,
            None,
        );
    }
    stable_sort(&mut out, &|a, b| {
        (a.strength as u8, a.kind as u8)
            .cmp(&(b.strength as u8, b.kind as u8))
            .then(b.effect.abs().total_cmp(&a.effect.abs()))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        append_synthetic_batch, compute_team_report, generate_synthetic_dataset, RecordOrder,
        SegmentKey,
    };
    use rand::{rngs::StdRng, Rng, SeedableRng};
    use std::collections::{BTreeMap, BTreeSet};

    const NOW: i64 = 1_798_500_000_000;

    /// `n` matured holdout people spread over 30 days with random answers and a chosen buying rule.
    fn world(
        n: usize,
        seed: u64,
        buys: impl Fn(&[usize; 7], i64) -> f64,
    ) -> (Vec<RecordVisit>, Vec<RecordOffer>, Vec<RecordOrder>) {
        let mut rng = StdRng::seed_from_u64(seed);
        let (mut visits, mut offers, mut orders) = (Vec::new(), Vec::new(), Vec::new());
        for i in 0..n {
            let mut answers: [usize; 7] = std::array::from_fn(|_| rng.gen_range(0..4));
            if seed >= 1_000 {
                answers[4] = answers[2]; // Q5 repeats Q3 word for word
            }
            let discount = DISCOUNT_TIERS_CENTS[rng.gen_range(0..TIERS)];
            let at = NOW - SEVEN_DAYS_MS - 30 * ONE_DAY_MS
                + (i as i64) * (30 * ONE_DAY_MS / n.max(1) as i64);
            let id = format!("o{i:05}");
            let source = ["meta", "tiktok", "google"][rng.gen_range(0..3)];
            visits.push(RecordVisit {
                visit_id: id.clone(),
                visitor_id: id.clone(),
                started_at: at,
                utm_source: Some(source.to_string()),
                utm_medium: None,
                utm_campaign: None,
                utm_content: None,
                ad_id: None,
                referrer: None,
                is_synthetic: false,
            });
            let map: BTreeMap<usize, usize> = answers.iter().copied().enumerate().collect();
            offers.push(RecordOffer {
                offer_id: id.clone(),
                attempt_id: id.clone(),
                visit_id: id.clone(),
                person_id: id.clone(),
                email: format!("{id}@example.com"),
                offer_code: id.clone(),
                arm: "random_holdout".to_string(),
                discount_cents: discount,
                list_price_cents: TEST_PRICE_CENTS,
                final_price_cents: TEST_PRICE_CENTS - discount,
                propensity_score: 1.0 / 3.0,
                policy_version: "v1".to_string(),
                segment_key: SegmentKey::from_answers(&map),
                answers: map,
                offered_at: at,
                reminder_opt_in: false,
                unsubscribed: false,
                reminder_status: "no_opt_in".to_string(),
                is_exploration: false,
                is_retake_return: false,
                is_synthetic: false,
            });
            if rng.gen::<f64>() < buys(&answers, discount) {
                orders.push(RecordOrder {
                    order_id: id.clone(),
                    offer_id: id.clone(),
                    person_id: id.clone(),
                    visit_id: id.clone(),
                    offer_code: id,
                    list_price_cents: TEST_PRICE_CENTS,
                    discount_cents: discount,
                    net_paid_cents: TEST_PRICE_CENTS - discount,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: at + ONE_DAY_MS,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }
        (visits, offers, orders)
    }

    /// Runs the whole report; `randomization` is overridden because these worlds have no bandit arm.
    fn proof_of(world: &(Vec<RecordVisit>, Vec<RecordOffer>, Vec<RecordOrder>)) -> ProofReport {
        let (visits, offers, orders) = world;
        let report = compute_team_report("real", NOW, visits, &[], offers, orders, &[], &[]);
        let bought: BTreeSet<_> = orders.iter().map(|o| o.offer_id.as_str()).collect();
        compute_proof(
            "real",
            NOW,
            visits,
            offers,
            &|o| NOW.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS,
            &|o| bought.contains(o.offer_id.as_str()),
            &report.intent_leaderboard,
            &report.funnel_dropoff.steps,
            CheckStatus::Passed,
        )
    }

    fn answer<'a>(p: &'a ProofReport, key: &str, index: usize) -> &'a AnswerProof {
        p.answers
            .iter()
            .find(|a| a.question_key == key && a.answer_index == index)
            .unwrap()
    }

    fn assert_finite(p: &ProofReport) {
        let text = format!("{p:?}");
        assert!(!text.contains("NaN") && !text.contains("inf"), "{text}");
    }

    #[test]
    fn planted_answer_effect_is_proven_and_holds_up() {
        let p = proof_of(&world(1800, 7, |a, _| if a[6] == 0 { 0.40 } else { 0.10 }));
        let hit = answer(&p, "q7_readiness", 0);
        let res = hit.result.as_ref().unwrap();
        assert_eq!(res.verdict, Verdict::Proven);
        assert!((res.lift_pp - 30.0).abs() < 8.0, "{}", res.lift_pp);
        assert!(res.settled && res.more_people == 0 && res.expected_at.is_none());
        assert!(res.daily_low_pp.unwrap() < res.ci_low_pp);
        assert!(res.daily_low_pp.unwrap() > 0.0);
        assert_eq!(res.stability.label, Some(StabilityLabel::HoldsUp));
        assert_eq!(res.stability.channels_checked, 3);
        assert_eq!(p.findings[0].kind, FindingKind::AnswerPredictsBuying);
        assert_eq!(p.findings[0].strength, Strength::Proven);
        assert_eq!(p.findings[0].subject, hit.subject);

        // The one question that matters is also the shortest quiz, and the rest are not needed.
        let q7 = p.questions[6].result.as_ref().unwrap();
        assert_eq!(q7.verdict, QuestionVerdict::Keep);
        assert!(q7.unique_share_pct.unwrap() > 70.0);
        let shortest = p.shortest_quiz.result.as_ref().unwrap();
        assert_eq!(shortest.question_keys, ["q7_readiness"]);
        assert_finite(&p);
    }

    #[test]
    fn nothing_survives_when_answers_do_not_matter() {
        let (mut proven, mut any_answer, mut any_combo, mut any_discount) = (0, 0, 0, 0);
        const RUNS: usize = 60;
        for seed in 0..RUNS as u64 {
            let p = proof_of(&world(900, seed, |_, _| 0.18));
            let has = |k: FindingKind| usize::from(p.findings.iter().any(|f| f.kind == k));
            proven += p.clock.result.as_ref().unwrap().proven;
            any_answer += has(FindingKind::AnswerPredictsBuying);
            any_combo += usize::from(p.combinations.survived > 0);
            any_discount += has(FindingKind::NeedsDiscount);
            assert_finite(&p);
        }
        // A 5% false-discovery level allows about 3 false alarms per 60 empty worlds.
        assert_eq!(proven, 0);
        assert!(any_answer <= 7, "answers: {any_answer}/{RUNS}");
        assert!(any_combo <= 7, "combinations: {any_combo}/{RUNS}");
        assert!(any_discount <= 7, "discounts: {any_discount}/{RUNS}");
    }

    #[test]
    fn daily_evidence_survives_looking_every_day() {
        let mut rng = StdRng::seed_from_u64(11);
        let (mut naive, mut safe) = (0, 0);
        for _ in 0..400 {
            let mut cells = [(0_usize, 0_usize); 2];
            let (mut naive_hit, mut safe_hit) = (false, false);
            for i in 1..=2000 {
                add(&mut cells[rng.gen_range(0..2)], rng.gen::<f64>() < 0.18);
                if i % 25 == 0 && cells.iter().all(|c| c.1 >= MIN_GROUP) {
                    if let Some((d, v)) = stratified_diff(&cells[..1], &cells[1..]) {
                        naive_hit |= two_sided_p(d / v.sqrt()) <= LEVEL;
                        safe_hit |=
                            look_every_day(&cells[..1], &cells[1..]).is_some_and(|x| x.0 <= LEVEL);
                    }
                }
            }
            naive += usize::from(naive_hit);
            safe += usize::from(safe_hit);
        }
        assert!(naive > 80, "ordinary test fooled {naive}/400 times");
        assert!(safe <= 20, "daily test fooled {safe}/400 times");
    }

    #[test]
    fn planted_discount_response_separates_who_needs_it() {
        // "Paying $25 up front" only buys at $10 off; "Nothing" buys at any price.
        let buys = |a: &[usize; 7], d| match (a[5], d) {
            (0, 1000) => 0.60,
            (0, _) => 0.05,
            (3, _) => 0.35,
            _ => 0.10,
        };
        let p = proof_of(&world(3600, 21, buys));
        let row = |i: usize| {
            p.discount_response
                .iter()
                .find(|d| d.question_key == "q6_barrier" && d.answer_index == i)
                .and_then(|d| d.result.as_ref())
                .unwrap()
        };
        assert_eq!(row(0).need, DiscountNeed::NeedsDiscount);
        assert!(row(0).q_value > 0.0 && row(0).q_value < 1e-40);
        let value = p.questions[5].result.as_ref().unwrap();
        assert_eq!(value.unique_low_pct, Some(110.6584));
        assert_eq!(value.unique_high_pct, Some(138.062));
        assert_eq!(row(0).best_discount_cents, 1000);
        assert_eq!(row(3).best_discount_cents, 300);
        assert_ne!(row(3).need, DiscountNeed::NeedsDiscount);
        assert_eq!(
            p.questions[2].result.as_ref().unwrap().verdict,
            QuestionVerdict::KeptForPricing
        );
        let q6 = p
            .group_pricing
            .iter()
            .find(|g| g.question_key == "q6_barrier")
            .and_then(|g| g.result.as_ref())
            .unwrap();
        // A positive estimate alone cannot certify a policy selected on the other fold.
        assert!(!q6.gain_is_clear && q6.ci_low_cents < 0.0);
        assert!((q6.gain_cents_per_100_offers - 3782.4818).abs() < 0.001);
        assert!((q6.ci_low_cents + 1416.9987).abs() < 0.001);
        let larger = proof_of(&world(10800, 21, buys));
        let q6 = larger.group_pricing[2].result.as_ref().unwrap();
        assert!(q6.gain_is_clear && q6.ci_low_cents > 0.0);
        // Expected gain: a quarter of people move from 5% x $11 to 60% x $4.
        assert!(
            (q6.gain_cents_per_100_offers - 4_625.0).abs() < 1_500.0,
            "{q6:?}"
        );
        assert!(p
            .findings
            .iter()
            .any(|f| f.kind == FindingKind::NeedsDiscount));
    }

    #[test]
    fn significant_response_with_uncertain_profit_has_no_discount_headline() {
        // Each tier gets about 300 people. Buying doubles, but the $6 and $10
        // tiers have the same expected contribution.
        let mut p = proof_of(&world(3600, 21, |_, d| match d {
            300 => 0.10,
            600 => 0.20,
            _ => 0.40,
        }));
        assert!(p
            .discount_response
            .iter()
            .filter_map(|r| r.result.as_ref())
            .all(|r| r.best_is_clear || r.need == DiscountNeed::NotClearYet));
        let d = &mut p.discount_response[0];
        let result = d.result.as_mut().unwrap();
        assert!(result.q_value < LEVEL && result.uplift_pp > 0.0 && !result.best_is_clear);
        assert_eq!(result.need, DiscountNeed::NotClearYet);
        // Even an inconsistent upstream classification cannot bypass the headline gate.
        result.need = DiscountNeed::NeedsDiscount;
        let subject = d.subject.clone();
        assert!(!findings(&p)
            .iter()
            .any(|f| f.kind == FindingKind::NeedsDiscount && f.subject == subject));
    }

    #[test]
    fn planted_combination_stays_exploratory_even_when_it_holds_up() {
        let p = proof_of(&world(2400, 5, |a, _| {
            if a[2] == 1 && a[6] == 0 {
                0.60
            } else {
                0.12
            }
        }));
        let c = &p.combinations;
        assert_eq!(c.tested, 15 * 16);
        assert_eq!(c.top.len(), TOP_COMBINATIONS);
        assert_eq!(c.top[0].subject, "Q3 Opposite-temp couple + Q7 This week");
        assert!(c.top[0].survives && c.top[0].ci_low_pp > 0.0);
        assert!(c.top[0].lift_pp > c.top[0].best_single_pp + 10.0);
        assert_eq!(c.top[0].stability.label, Some(StabilityLabel::HoldsUp));
        assert_eq!(c.top[0].stability.channels_checked, 3);
        assert!(!p
            .findings
            .iter()
            .any(|f| f.kind == FindingKind::CombinationPredictsBuying));
    }

    #[test]
    fn a_pair_that_only_echoes_one_answer_does_not_survive() {
        let p = proof_of(&world(2400, 6, |a, _| if a[6] == 0 { 0.50 } else { 0.12 }));
        assert_eq!(p.combinations.tested, 15 * 16);
        assert_eq!(p.combinations.survived, 0);
    }

    #[test]
    fn follow_up_answers_name_the_path_that_leads_to_them() {
        for (i, key) in all_branch_keys().into_iter().enumerate() {
            assert_eq!(branch_key_for_q1(i), key);
        }
        let p = proof_of(&world(0, 1, |_, _| 0.0));
        let subjects: BTreeSet<&str> = p.answers.iter().map(|a| a.subject.as_str()).collect();
        assert_eq!(subjects.len(), 40);
        assert!(subjects.contains("Q2 Warm bed (Night wake-ups)"));
    }

    #[test]
    fn an_effect_that_reverses_halfway_is_not_stable() {
        let flat = (10, 100);
        let up = ([flat, flat, (45, 100)], [flat; TIERS]);
        let down = ([flat; TIERS], [flat, flat, (20, 100)]);
        let s = replicate(up, down, &[], 0.01, true);
        assert_eq!(s.label, Some(StabilityLabel::NotStableYet));
        let s = replicate(up, up, &[], 0.001, true);
        assert_eq!(s.label, Some(StabilityLabel::HoldsUp));
        // A channel that significantly points the other way blocks "holds up".
        let against = ([flat; TIERS], [(50, 100); TIERS]);
        let s = replicate(up, up, &[up, against], 0.001, true);
        assert_eq!((s.channels_checked, s.channels_agreeing), (2, 1));
        assert_eq!(s.label, Some(StabilityLabel::NotStableYet));
        // Too few people in a half: no numbers at all.
        let thin = ([(1, 5), (0, 0), (0, 0)], [flat; TIERS]);
        let s = replicate(thin, up, &[], 0.01, true);
        assert_eq!((s.status, s.more_needed), (ProofStatus::Pending, 15));
        assert!(s.first_half_pp.is_none() && s.label.is_none());
    }

    #[test]
    fn a_repeated_question_adds_nothing_of_its_own() {
        // Seeds from 1000 make Q5 repeat Q3 exactly; only Q3 (and so Q5) predicts buying.
        let p = proof_of(&world(2400, 1_000, |a, _| [0.05, 0.45, 0.20, 0.10][a[2]]));
        let q = |s: usize| p.questions[s].result.as_ref().unwrap();
        assert_eq!(q(2).most_similar_question.as_deref(), Some("q5_tried"));
        assert_eq!(q(2).similarity_pct, Some(100.0));
        for s in [2, 4] {
            assert!(q(s).alone_share_pct.unwrap() > 70.0);
            assert!(q(s).unique_share_pct.unwrap() < SMALL_SHARE_PCT);
        }
        let shortest = p.shortest_quiz.result.as_ref().unwrap();
        assert_eq!(shortest.question_keys.len(), 1);
    }

    #[test]
    fn empty_and_tiny_inputs_stay_pending_without_numbers() {
        for n in [0, 1, 7, 19] {
            let p = proof_of(&world(n, 3, |_, _| 0.5));
            assert_eq!(
                (p.clock.status, p.clock.more_needed),
                (ProofStatus::Pending, 20 - n)
            );
            assert!(p.clock.result.is_none() && p.findings.is_empty());
            assert_eq!(p.answers.len(), 40);
            assert!(p.answers.iter().all(|a| a.status == ProofStatus::Pending
                && a.result.is_none()
                && a.more_needed > 0));
            assert!(p
                .discount_response
                .iter()
                .all(|d| d.result.is_none() && d.more_needed > 0));
            assert!(p
                .group_pricing
                .iter()
                .all(|g| g.result.is_none() && g.more_needed > 0));
            assert!(p
                .questions
                .iter()
                .all(|q| q.result.is_none() && q.more_needed > 0));
            assert!(p.shortest_quiz.result.is_none() && p.combinations.top.is_empty());
            assert_eq!(p.combinations.status, ProofStatus::Pending);
            assert_finite(&p);
        }
        // Nobody buys, or everybody does: no variance, no division by zero.
        for rate in [0.0, 1.0] {
            let p = proof_of(&world(900, 4, |_, _| rate));
            assert_eq!(p.clock.status, ProofStatus::Ready);
            assert!(p.findings.is_empty());
            assert_finite(&p);
        }
    }

    #[test]
    fn mixed_scopes_and_bandit_people_are_refused() {
        let (visits, mut offers, orders) = world(900, 7, |a, _| if a[6] == 0 { 0.5 } else { 0.1 });
        offers[0].is_synthetic = true;
        let mixed = proof_of(&(visits.clone(), offers.clone(), orders.clone()));
        assert_eq!(mixed.clock.n, 0);
        assert!(mixed.answers.iter().all(|a| a.n == 0 && a.result.is_none()));
        assert!(mixed.findings.is_empty());

        offers[0].is_synthetic = false;
        for o in offers.iter_mut().skip(100) {
            o.arm = "bandit".to_string();
        }
        assert_eq!(proof_of(&(visits, offers, orders)).clock.n, 100);
    }

    #[test]
    fn a_broken_random_split_silences_every_finding() {
        let (visits, mut offers, orders) = world(1800, 7, |a, _| if a[6] == 0 { 0.5 } else { 0.1 });
        for (i, o) in offers.iter_mut().enumerate() {
            if i % 3 != 0 {
                o.discount_cents = 300;
            }
        }
        let report = compute_team_report("real", NOW, &visits, &[], &offers, &orders, &[], &[]);
        assert_eq!(report.proof.randomization, CheckStatus::Failed);
        assert!(report.proof.findings.is_empty());
        assert!(report
            .proof
            .randomization_reason
            .as_deref()
            .unwrap()
            .contains("sample ratio"));
        assert!(report
            .intent_leaderboard
            .iter()
            .all(|r| !r.fdr_significant && !r.naive_misleading));
        assert!(report
            .proof
            .discount_response
            .iter()
            .filter_map(|d| d.result.as_ref())
            .all(|r| !r.best_is_clear && r.need == DiscountNeed::NotClearYet));
        assert!(report
            .proof
            .group_pricing
            .iter()
            .filter_map(|g| g.result.as_ref())
            .all(|r| !r.gain_is_clear));
        assert!(report
            .proof
            .questions
            .iter()
            .filter_map(|q| q.result.as_ref())
            .all(|r| r.verdict == QuestionVerdict::NotClearYet));
        assert!(
            report.proof.shortest_quiz.result.is_none() && report.proof.combinations.top.is_empty()
        );
        assert!(report
            .funnel_dropoff
            .onboarding_summary
            .highest_signal_question
            .is_empty());
        let clock = report.proof.clock.result.unwrap();
        assert_eq!((clock.proven, clock.likely), (0, 0));
    }

    #[test]
    fn sleep_symptoms_are_never_pricing_segments() {
        // PRICING_STEPS is exactly the set of answers that can move someone between segments.
        for step in 0..TOTAL_QUIZ_STEPS {
            let moves = (0..4_usize.pow(7)).any(|code| {
                let base: BTreeMap<usize, usize> = (0..7)
                    .map(|s| (s, code / 4_usize.pow(s as u32) % 4))
                    .collect();
                let mut other = base.clone();
                other.insert(step, 0);
                SegmentKey::from_answers(&base) != SegmentKey::from_answers(&other)
            });
            assert_eq!(moves, PRICING_STEPS.contains(&step), "step {step}");
        }
        let p = proof_of(&world(3600, 9, |a, _| if a[0] == 0 { 0.4 } else { 0.1 }));
        let symptom = |k: &str| ["q1", "q2", "q4"].iter().any(|s| k.starts_with(s));
        assert_eq!((p.discount_response.len(), p.group_pricing.len()), (16, 4));
        assert!(!p.discount_response.iter().any(|d| symptom(&d.question_key)));
        assert!(!p.group_pricing.iter().any(|g| symptom(&g.question_key)));
        assert!(p
            .answers
            .iter()
            .all(|a| a.used_for_pricing != symptom(&a.question_key)));
        assert!(p
            .questions
            .iter()
            .all(|q| q.used_for_pricing != symptom(&q.question_key)));
        // They still report how well they predict.
        assert_eq!(
            answer(&p, "q1_disruption", 0)
                .result
                .as_ref()
                .unwrap()
                .verdict,
            Verdict::Proven
        );
    }

    #[test]
    fn maturity_and_uniform_allocation_are_required() {
        let (visits, mut offers, _) = world(24, 4, |_, _| 0.0);
        offers[19].offered_at = NOW - SEVEN_DAYS_MS;
        offers[20].offered_at = NOW - SEVEN_DAYS_MS + 1;
        offers[21].arm = "bandit".into();
        offers[22].offered_at = NOW + 1;
        offers[23].offered_at = NOW;
        let run = |offers: &[RecordOffer]| {
            compute_team_report("real", NOW, &visits, &[], offers, &[], &[], &[]).proof
        };
        let p = run(&offers);
        assert_eq!(p.clock.n, 20);
        assert_eq!(p.clock.result.as_ref().unwrap().waiting_to_mature, 2);
        assert!(p.answers.iter().all(|a| a.result.is_none()));
        assert!(p.combinations.top.is_empty());
        assert_finite(&p);
        for propensity in [0.5, f64::NAN] {
            offers[0].propensity_score = propensity;
            let invalid = run(&offers);
            assert_eq!(invalid.randomization, CheckStatus::Failed);
            assert_eq!(invalid.clock.n, 0);
            assert!(invalid.findings.is_empty());
        }
    }

    #[test]
    fn uniform_bound_uses_cell_counts_and_covers_all_answers() {
        let g = [(50, 100); TIERS];
        let c = [(30, 300); TIERS];
        let (q, lo, hi) = look_every_day(&g, &c).unwrap();
        assert!((q / 2.7763177747759624e-22 - 1.0).abs() < 1e-10);
        assert!((lo - 0.2135518177579273).abs() < 1e-12);
        assert!((hi + lo - 0.8).abs() < 1e-12);
        assert!(look_every_day(&[(0, 0), g[1], g[2]], &c).is_none());
        let (_, low, high) = look_every_day(&[(0, 20); TIERS], &[(0, 20); TIERS]).unwrap();
        assert!(low < 0.0 && high > 0.0);
        assert_eq!(missing_contrast_group(&[(0, 20), (0, 0), (0, 0)]), 2);
        assert_eq!(missing_contrast_group(&[(0, 6), (0, 7), (0, 7)]), 0);
        assert_eq!(missing_contrast_group(&[(0, 6), (0, 6), (0, 7)]), 1);
        assert!(probability(0.0) > 0.0);
    }

    #[test]
    fn planning_uses_alternative_variance_and_respects_minimum_groups() {
        let z = z_for(LEVEL / ANSWERS as f64);
        assert_eq!(planned_people(25, 75, 0.2, 0.1, z), Some(1581));
        assert_eq!(people_for_rates(25, 75, 0.1, 0.2, z), Some(1204));
        assert_eq!(planned_people(0, 75, 0.2, 0.1, z), None);
        assert_eq!(planned_people(25, 75, 0.2, 0.0, z), None);
        assert_eq!(planned_people(1, 99, 0.0, 1.0, z), Some(2000));
    }

    #[test]
    fn dates_and_projection_are_exact() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_709_164_800_000), "2024-02-29T00:00:00Z");
        assert_eq!(iso_utc(NOW), "2026-12-28T23:20:00Z");
        assert!((z_for(0.05) - 1.96).abs() < 1e-3);

        let pace = Pace {
            offered: vec![NOW - 3 * ONE_DAY_MS, NOW - ONE_DAY_MS],
            per_day: 2.0,
        };
        // Already here: waits only for their 7 days. Still to come: 4 more people at 2 a day.
        assert_eq!(pace.matured_at(2, NOW), Some(NOW + 6 * ONE_DAY_MS));
        assert_eq!(pace.matured_at(6, NOW), Some(NOW + 9 * ONE_DAY_MS));
        let stalled = Pace {
            offered: vec![],
            per_day: 0.0,
        };
        assert_eq!(stalled.matured_at(1, NOW), None);
    }

    #[test]
    fn clock_only_moves_forward_as_people_arrive() {
        let mut last = 0.0;
        for n in [100, 400, 1200] {
            let p = proof_of(&world(n, 2, |_, _| 0.15));
            let r = p.clock.result.unwrap();
            assert!(r.percent > last && r.percent <= 100.0, "{n}: {}", r.percent);
            last = r.percent;
        }
    }

    #[test]
    fn simulated_report_is_deterministic_and_matches_the_leaderboard() {
        let mut ds = generate_synthetic_dataset(NOW, 3600, 2026_1229);
        for _ in 0..4 {
            append_synthetic_batch(&mut ds, NOW, 500);
        }
        let run = || {
            compute_team_report(
                "synthetic",
                NOW,
                &ds.visits,
                &ds.exposures,
                &ds.offers,
                &ds.orders,
                &ds.events,
                &ds.policy_history,
            )
        };
        let report = run();
        assert_eq!(format!("{:?}", report.proof), format!("{:?}", run().proof));
        assert_eq!(
            report.proof.clock.n,
            report.bandit_comparison.random_holdout.mature_offers
        );
        for a in &report.proof.answers {
            let row = report
                .intent_leaderboard
                .iter()
                .find(|r| r.question_key == a.question_key && r.answer_index == a.answer_index)
                .unwrap();
            assert_eq!(row.mature_random_n, a.n);
        }
        assert_finite(&report.proof);
    }

    #[test]
    fn pace_sorts_offered_timestamps_deterministically() {
        let now = NOW;
        let o1 = RecordOffer {
            offer_id: "1".into(),
            attempt_id: "1".into(),
            visit_id: "1".into(),
            person_id: "1".into(),
            email: "1@example.com".into(),
            offer_code: "1".into(),
            arm: "random_holdout".into(),
            discount_cents: 300,
            list_price_cents: 1000,
            final_price_cents: 700,
            propensity_score: 0.5,
            policy_version: "v1".into(),
            segment_key: SegmentKey::PriceSensitiveReady,
            answers: BTreeMap::new(),
            offered_at: now - 1000,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".into(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        };
        let o2 = RecordOffer {
            offered_at: now - 5000,
            ..o1.clone()
        };
        let o3 = RecordOffer {
            offered_at: now - 2000,
            ..o1.clone()
        };
        let p1 = Person {
            tier: 0,
            bought: false,
            answers: [0; TOTAL_QUIZ_STEPS],
            offer: &o1,
        };
        let p2 = Person {
            tier: 0,
            bought: false,
            answers: [0; TOTAL_QUIZ_STEPS],
            offer: &o2,
        };
        let p3 = Person {
            tier: 0,
            bought: false,
            answers: [0; TOTAL_QUIZ_STEPS],
            offer: &o3,
        };
        let holdout = [p1, p2, p3];
        let pace = Pace::new(&holdout, now, &|_| true);
        assert_eq!(pace.offered, vec![now - 5000, now - 2000, now - 1000]);
    }

    #[test]
    fn pace_matured_at_overflow_guard_returns_none() {
        let pace = Pace {
            offered: vec![],
            per_day: 1e-20,
        };
        assert_eq!(pace.matured_at(10, NOW), None);
    }

    #[test]
    fn q2_label_avoids_empty_parens_when_path_empty() {
        let mut labels = vec![String::new(); ANSWERS];
        let col = Q2_FIRST;
        labels[col] = "Q2 Wakes".into();
        let path = labels[(col - Q2_FIRST) / 4].trim_start_matches("Q1 ");
        if !path.is_empty() {
            labels[col] = format!("{} ({path})", labels[col]);
        }
        assert_eq!(labels[col], "Q2 Wakes");
    }
}
