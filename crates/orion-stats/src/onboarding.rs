//! Onboarding analysis: what happens between an ad click and a paid test, person by person.
//!
//! Each distinct offer holder counts once, including people sharing a browser. For anonymous
//! visitors, keep the furthest attempt, then the earliest. Exclude later retakes. Rates stay null
//! until their group is large enough. Comparisons measure associations.

use crate::analysis::{
    RecordEvent, RecordExposure, RecordOffer, RecordOrder, RecordVisit, DROP_IDLE_MS,
    MARGIN_SPREAD_CENTS, SEVEN_DAYS_MS,
};
use crate::{benjamini_hochberg, erfc_approx, wilson_95, CheckStatus};
use causal_engine::{
    binary_entropy_bits, rank_probes_by_voi, stable_order, stable_sort, ProbeOptionDist,
    VoiProbeCandidate,
};
use orion_core::{
    all_branch_keys, branch_key_for_q1, q1_question, q2_for_branch, question_for_step,
    QuizQuestion, TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// Smallest group for any rate, spread or comparison (same 20 as the price-split checks).
pub use crate::proof::MIN_GROUP;
/// Smallest number of settled starts behind the finish rate of one hour-and-day cell.
pub const MIN_CELL: usize = MIN_GROUP;
/// Smallest number of people behind any drawn path, so no path describes a person.
pub const MIN_PATH: usize = 5;
/// Starts needed to test whether arrivals follow the clock (five expected per hour).
pub const MIN_ARRIVALS: usize = 120;

const LAST_STEP: usize = TOTAL_QUIZ_STEPS - 1;
const FDR_LIMIT: f64 = 0.05;
const SLOW_FACTOR: f64 = 1.25;
const MAX_CHANNELS: usize = 8;
const HOUR_MS: i64 = 3_600_000;
const MINUTE_MS: i64 = 60_000;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/// A person going back and replacing an answer they had already given to the same question.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerChange {
    pub attempt_id: String,
    pub question_key: String,
    pub from_answer: usize,
    pub to_answer: usize,
}

/// First time checkout was started for an offer.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckoutStart {
    pub offer_id: String,
    pub started_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingCount {
    pub source: String,
    pub views: usize,
    #[serde(default)]
    pub settled_views: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingViews {
    pub recorded_since: i64,
    #[serde(default)]
    pub settled_before: i64,
    pub by_source: Vec<LandingCount>,
}

/// Where the number of landing page views comes from.
#[derive(Debug, Clone, Copy)]
pub enum LandingSource<'a> {
    /// Every visit row is a landing view (simulated cohort).
    Visits,
    /// Anonymous hourly counter (real traffic, where a visit row only appears at quiz start).
    Counter(Option<&'a LandingViews>),
}

#[derive(Debug, Clone, Copy)]
pub struct OnboardingInput<'a> {
    pub now_ms: i64,
    pub visits: &'a [RecordVisit],
    pub exposures: &'a [RecordExposure],
    pub offers: &'a [RecordOffer],
    pub orders: &'a [RecordOrder],
    pub events: &'a [RecordEvent],
    pub answer_changes: &'a [AnswerChange],
    pub checkout_starts: &'a [CheckoutStart],
    pub repeat_attempt_ids: &'a [String],
    pub landing: LandingSource<'a>,
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Pending,
    Ready,
}

impl Status {
    fn from_n(n: usize, min_n: usize) -> Self {
        if n >= min_n {
            Self::Ready
        } else {
            Self::Pending
        }
    }

    fn is_ready(self) -> bool {
        self == Self::Ready
    }
}

/// `count` out of `n`, with a 95% Wilson interval. Ready from `MIN_GROUP` people.
#[derive(Debug, Clone, Serialize)]
pub struct Share {
    pub count: usize,
    pub n: usize,
    pub status: Status,
    pub rate: Option<f64>,
    pub ci_low: Option<f64>,
    pub ci_high: Option<f64>,
}

/// Quartiles and 90th percentile of a duration. Ready from `MIN_GROUP` people.
#[derive(Debug, Clone, Serialize)]
pub struct Spread {
    pub n: usize,
    pub status: Status,
    pub p25_ms: Option<i64>,
    pub median_ms: Option<i64>,
    pub p75_ms: Option<i64>,
    pub p90_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Higher,
    Lower,
    NoClearDifference,
}

/// `group` minus `reference`, with a Newcombe interval and a false-discovery-adjusted q-value.
#[derive(Debug, Clone, Serialize)]
pub struct Comparison {
    pub status: Status,
    pub group: Share,
    pub reference: Share,
    pub diff_pp: Option<f64>,
    pub ci_low_pp: Option<f64>,
    pub ci_high_pp: Option<f64>,
    pub q_value: Option<f64>,
    pub verdict: Option<Verdict>,
    #[serde(skip)]
    p_value: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuestionRef {
    pub step_index: usize,
    pub number: String,
    pub question_key: String,
    pub branch_key: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OnboardingReport {
    pub minimums: Minimums,
    pub basis: Basis,
    pub findings: Vec<Finding>,
    pub landing: Landing,
    pub survival: Vec<SurvivalCurve>,
    pub hesitation: Vec<HesitationRow>,
    pub second_thoughts: SecondThoughts,
    pub pace: Pace,
    pub question_value: Vec<QuestionValueRow>,
    pub paths: PathMap,
    pub channels: Vec<ChannelRow>,
    pub gaps: Vec<GapRow>,
    pub arrivals: Arrivals,
}

#[derive(Debug, Clone, Serialize)]
pub struct Minimums {
    pub group: usize,
    pub arrival_cell: usize,
    pub path: usize,
    pub arrival_pattern: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Basis {
    pub attempts: usize,
    pub people: usize,
    pub extra_attempts_excluded: usize,
    pub in_progress: usize,
    pub finished: usize,
    pub claimed: usize,
    pub mature_offers: usize,
    pub bought_7d: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Finding {
    pub kind: &'static str,
    pub subject_key: Option<String>,
    pub subject_label: Option<String>,
    pub segment_key: Option<String>,
    pub value: Option<f64>,
    pub ci_low: Option<f64>,
    pub ci_high: Option<f64>,
    pub unit: &'static str,
    pub n: usize,
    pub min_n: usize,
    pub status: Status,
    pub detected: bool,
    /// Selected from overlapping behaviour cohorts, for follow-up only.
    pub exploratory: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Landing {
    pub recorded: bool,
    pub recorded_since: Option<i64>,
    pub views: usize,
    pub started: Share,
}

#[derive(Debug, Clone, Serialize)]
pub struct SurvivalCurve {
    pub branch_key: String,
    pub starts: usize,
    pub points: Vec<SurvivalPoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SurvivalPoint {
    pub key: String,
    pub still_in: Share,
    pub time_to_reach: Spread,
}

#[derive(Debug, Clone, Serialize)]
pub struct HesitationRow {
    pub question: QuestionRef,
    pub everyone: Spread,
    pub buyers: Spread,
    pub non_buyers: Spread,
    pub slow_above_ms: Option<i64>,
    pub claim_slow_vs_fast: Comparison,
    pub buy_slow_vs_fast: Comparison,
}

#[derive(Debug, Clone, Serialize)]
pub struct SecondThoughts {
    pub people: Share,
    pub questions: Vec<SecondThoughtRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SecondThoughtRow {
    pub question: QuestionRef,
    pub changed: Share,
    pub top_switch: Option<AnswerSwitch>,
    pub claim_changed_vs_kept: Comparison,
    pub buy_changed_vs_kept: Comparison,
}

#[derive(Debug, Clone, Serialize)]
pub struct AnswerSwitch {
    pub from_label: String,
    pub to_label: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Pace {
    pub n: usize,
    pub min_n: usize,
    pub status: Status,
    pub groups: Vec<PaceGroup>,
    pub claim_slow_vs_fast: Comparison,
    pub buy_slow_vs_fast: Comparison,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaceGroup {
    pub key: &'static str,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub people: usize,
    pub claimed: Share,
    pub bought: Share,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionAdvice {
    Keep,
    Shorten,
    MoveLater,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuestionValueRow {
    pub question: QuestionRef,
    pub rank: Option<usize>,
    pub median_ms: Option<i64>,
    pub left_here: Share,
    pub n: usize,
    pub min_n: usize,
    pub status: Status,
    pub answers_compared: usize,
    pub measured_bits: Option<f64>,
    pub noise_bits: Option<f64>,
    pub signal_bits: Option<f64>,
    pub bits_per_minute: Option<f64>,
    pub q_value: Option<f64>,
    pub signal_proven: bool,
    pub advice: Option<QuestionAdvice>,
    #[serde(default)]
    pub voi_cents_per_min: Option<f64>,
    #[serde(default)]
    pub drop_adjusted_signal: Option<f64>,
    #[serde(skip)]
    p_value: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathMap {
    pub n: usize,
    pub min_n: usize,
    pub status: Status,
    pub nodes: Vec<PathNode>,
    pub links: Vec<PathLink>,
    pub top_paths: Vec<PathRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathNode {
    pub id: String,
    pub column: usize,
    pub label: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathLink {
    pub from: String,
    pub to: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathRow {
    pub node_ids: Vec<String>,
    pub count: usize,
    pub share: f64,
    pub ci_low: f64,
    pub ci_high: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChannelRow {
    pub channel: String,
    pub starts: usize,
    pub steps: Vec<ChannelStep>,
    pub worst_step_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChannelStep {
    pub step_key: String,
    pub left: Share,
    pub vs_others_pp: Option<f64>,
    pub vs_others_low_pp: Option<f64>,
    pub vs_others_high_pp: Option<f64>,
    pub q_value: Option<f64>,
    pub verdict: Option<Verdict>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GapRow {
    pub key: &'static str,
    pub from: &'static str,
    pub to: &'static str,
    pub moved_on: Share,
    pub stalled: usize,
    pub still_open: usize,
    pub time: Spread,
    pub buckets: Vec<GapBucket>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GapBucket {
    pub up_to_ms: Option<i64>,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Arrivals {
    pub timezone: &'static str,
    pub timezone_label: &'static str,
    pub n: usize,
    pub min_n: usize,
    pub status: Status,
    pub pattern_p_value: Option<f64>,
    pub follows_clock: Option<bool>,
    pub busiest_hour: Option<usize>,
    pub hours: Vec<ArrivalSlot>,
    pub days: Vec<ArrivalSlot>,
    pub cells: Vec<ArrivalCell>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArrivalSlot {
    pub index: usize,
    pub starts: usize,
    pub finished: Share,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArrivalCell {
    pub day: usize,
    pub hour: usize,
    pub starts: usize,
    pub n: usize,
    pub finish_rate: Option<f64>,
    pub ci_low: Option<f64>,
    pub ci_high: Option<f64>,
    pub status: Status,
}

// ---------------------------------------------------------------------------
// Small statistics
// ---------------------------------------------------------------------------

/// Round to six decimals; never lets NaN, infinity or negative zero reach JSON.
fn tidy(x: f64) -> f64 {
    let r = (x * 1e6).round() / 1e6;
    if r.is_finite() && r != 0.0 {
        r
    } else {
        0.0
    }
}

fn share((count, n): Tally) -> Share {
    let status = Status::from_n(n, MIN_GROUP);
    let w = wilson_95(count, n).filter(|_| status.is_ready());
    Share {
        count,
        n,
        status,
        rate: w.as_ref().map(|w| tidy(w.rate)),
        ci_low: w.as_ref().map(|w| tidy(w.low)),
        ci_high: w.as_ref().map(|w| tidy(w.high)),
    }
}

/// Positions `0..n` in the given order, ties by position. The one sort every ranking here uses,
/// which keeps the WASM binary small.
fn order(n: usize, cmp: &dyn Fn(usize, usize) -> Ordering) -> Vec<usize> {
    stable_order(n, cmp)
}

/// Interpolate on (n - 1) and round half milliseconds up, including at p90.
fn percentile(sorted: &[i64], percent: usize) -> Option<i64> {
    let pos = sorted.len().checked_sub(1)? * percent.min(100);
    let lo = i128::from(*sorted.get(pos / 100)?);
    let hi = i128::from(*sorted.get(pos.div_ceil(100))?);
    Some((lo + ((hi - lo) * (pos % 100) as i128 + 50) / 100) as i64)
}

fn spread(mut values: Vec<i64>) -> Spread {
    let n = values.len();
    let status = Status::from_n(n, MIN_GROUP);
    if status.is_ready() {
        stable_sort(&mut values, &|a, b| a.cmp(b));
    }
    let pick = |p| percentile(&values, p).filter(|_| status.is_ready());
    Spread {
        n,
        status,
        p25_ms: pick(25),
        median_ms: pick(50),
        p75_ms: pick(75),
        p90_ms: pick(90),
    }
}

/// (count, n)
type Tally = (usize, usize);

fn add(t: &mut Tally, hit: bool) {
    t.0 += usize::from(hit);
    t.1 += 1;
}

fn compare(group: Tally, reference: Tally) -> Comparison {
    let mut out = Comparison {
        status: Status::Pending,
        group: share(group),
        reference: share(reference),
        diff_pp: None,
        ci_low_pp: None,
        ci_high_pp: None,
        q_value: None,
        verdict: None,
        p_value: 1.0,
    };
    let (Some(a), Some(b)) = (
        wilson_95(group.0, group.1),
        wilson_95(reference.0, reference.1),
    ) else {
        return out;
    };
    if group.1 < MIN_GROUP || reference.1 < MIN_GROUP {
        return out;
    }
    let diff = a.rate - b.rate;
    let down = ((a.rate - a.low).powi(2) + (b.high - b.rate).powi(2)).sqrt();
    let up = ((a.high - a.rate).powi(2) + (b.rate - b.low).powi(2)).sqrt();
    out.status = Status::Ready;
    out.diff_pp = Some(tidy(diff * 100.0));
    out.ci_low_pp = Some(tidy((diff - down) * 100.0));
    out.ci_high_pp = Some(tidy((diff + up) * 100.0));

    let pooled = (group.0 + reference.0) as f64 / (group.1 + reference.1) as f64;
    let var = pooled * (1.0 - pooled) * (1.0 / group.1 as f64 + 1.0 / reference.1 as f64);
    if var > 1e-12 {
        out.p_value = erfc_approx(diff.abs() / (2.0 * var).sqrt()).clamp(0.0, 1.0);
    }
    out
}

/// One Benjamini-Hochberg family: every ready comparison passed in is judged together.
fn adjust(mut family: Vec<&mut Comparison>) {
    family.retain(|c| c.status.is_ready());
    let q = benjamini_hochberg(&family.iter().map(|c| c.p_value).collect::<Vec<_>>());
    for (c, q) in family.into_iter().zip(q) {
        c.q_value = Some(tidy(q));
        c.verdict = Some(match c.diff_pp {
            Some(d) if q <= FDR_LIMIT && d > 0.0 => Verdict::Higher,
            Some(d) if q <= FDR_LIMIT && d < 0.0 => Verdict::Lower,
            _ => Verdict::NoClearDifference,
        });
    }
}

/// Exact chi-square tail for the 1 to 3 degrees of freedom a four-option question can have.
fn chi_square_tail_small(x: f64, df: usize) -> f64 {
    let x = x.max(0.0);
    match df {
        0 => 1.0,
        1 => erfc_approx((x / 2.0).sqrt()),
        2 => (-x / 2.0).exp(),
        _ => {
            erfc_approx((x / 2.0).sqrt())
                + (2.0 * x / std::f64::consts::PI).sqrt() * (-x / 2.0).exp()
        }
    }
    .clamp(0.0, 1.0)
}

/// Wilson-Hilferty chi-square tail, accurate for the 23 degrees of freedom used by the clock test.
fn chi_square_tail_large(x: f64, df: usize) -> f64 {
    let k = 2.0 / (9.0 * df.max(1) as f64);
    let z = ((x.max(0.0) / df.max(1) as f64).cbrt() - (1.0 - k)) / k.sqrt();
    (0.5 * erfc_approx(z / std::f64::consts::SQRT_2)).clamp(0.0, 1.0)
}

// ---------------------------------------------------------------------------
// Pacific time
// ---------------------------------------------------------------------------

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// Monday = 0.
fn weekday(days: i64) -> i64 {
    (days + 3).rem_euclid(7)
}

/// (weekday with Monday = 0, hour) in Los Angeles, with US daylight saving rules.
fn pacific_day_hour(ts_ms: i64) -> (usize, usize) {
    let days = ts_ms.div_euclid(24 * HOUR_MS);
    let mut year = 1970 + (days as f64 / 365.2425).floor() as i64;
    if days < days_from_civil(year, 1, 1) {
        year -= 1;
    } else if days >= days_from_civil(year + 1, 1, 1) {
        year += 1;
    }
    let first_sunday = |month: i64| {
        let first = days_from_civil(year, month, 1);
        first + 6 - weekday(first)
    };
    // 2 AM standard = 10:00 UTC in March, 2 AM daylight = 09:00 UTC in November.
    let dst_start = first_sunday(3)
        .saturating_add(7)
        .saturating_mul(24 * HOUR_MS)
        .saturating_add(10 * HOUR_MS);
    let dst_end = first_sunday(11)
        .saturating_mul(24 * HOUR_MS)
        .saturating_add(9 * HOUR_MS);
    let offset_hours = if (dst_start..dst_end).contains(&ts_ms) {
        7
    } else {
        8
    };
    let local_hours = ts_ms.div_euclid(HOUR_MS).saturating_sub(offset_hours);
    (
        weekday(local_hours.div_euclid(24)) as usize,
        local_hours.rem_euclid(24) as usize,
    )
}

// ---------------------------------------------------------------------------
// Journeys
// ---------------------------------------------------------------------------

fn branch_index(q1_answer: usize) -> usize {
    let key = branch_key_for_q1(q1_answer);
    all_branch_keys()
        .iter()
        .position(|b| *b == key)
        .unwrap_or(0)
}

/// The ten question slots: Q1, the four Q2 branches, then Q3 to Q7.
fn slot_questions() -> Vec<QuizQuestion> {
    let mut out = vec![q1_question()];
    out.extend(all_branch_keys().into_iter().map(q2_for_branch));
    out.extend((2..TOTAL_QUIZ_STEPS).filter_map(|s| question_for_step(s, None)));
    out
}

fn question_ref(q: &QuizQuestion) -> QuestionRef {
    QuestionRef {
        step_index: q.step_index,
        number: format!("Q{}", q.step_index + 1),
        question_key: q.key.clone(),
        branch_key: q.branch_key.clone(),
        title: q.title.clone(),
    }
}

fn option_label(q: &QuizQuestion, answer: usize) -> String {
    q.options
        .iter()
        .find(|o| o.index == answer)
        .map_or_else(|| format!("Option {}", answer + 1), |o| o.short_tag.clone())
}

fn step_key(step: usize) -> String {
    format!("q{}", step + 1)
}

#[derive(Clone, Copy, Default)]
struct StepSeen {
    shown_at: Option<i64>,
    answered_at: Option<i64>,
    answer: Option<usize>,
    latency_ms: i64,
    /// First and last answer, when the person went back and changed it.
    changed: Option<(usize, usize)>,
}

struct Journey<'a> {
    attempt_id: &'a str,
    visitor_id: &'a str,
    channel: usize,
    started_at: i64,
    last_activity: i64,
    steps: [StepSeen; TOTAL_QUIZ_STEPS],
    /// Furthest question that appeared on screen.
    reached: usize,
    finished_at: Option<i64>,
    offer: Option<&'a RecordOffer>,
    checkout_at: Option<i64>,
    ordered_at: Option<i64>,
    idle: bool,
    mature: bool,
}

impl Journey<'_> {
    fn finished(&self) -> bool {
        self.finished_at.is_some()
    }

    /// The quiz outcome is known: finished, or idle for 30 minutes.
    fn quiz_settled(&self) -> bool {
        self.finished() || self.idle
    }

    /// The claim outcome is known: claimed, or idle for 30 minutes.
    fn claim_settled(&self) -> bool {
        self.offer.is_some() || self.idle
    }

    fn bought_7d(&self) -> bool {
        self.offer.zip(self.ordered_at).is_some_and(|(o, ts)| {
            ts >= o.offered_at && ts.saturating_sub(o.offered_at) <= SEVEN_DAYS_MS
        })
    }

    fn branch(&self) -> Option<usize> {
        self.steps[0].answer.map(branch_index)
    }

    fn slot(&self, step: usize) -> Option<usize> {
        match step {
            0 => Some(0),
            1 => self.branch().map(|b| b + 1),
            _ => Some(step + 3),
        }
    }

    /// The step behind a question slot, if this person was shown that question.
    fn at_slot(&self, slot: usize) -> Option<&StepSeen> {
        let step = match slot {
            0 => 0,
            1..=4 => 1,
            _ => slot - 3,
        };
        if self.slot(step) == Some(slot) {
            self.steps.get(step)
        } else {
            None
        }
    }

    /// Same definition as the funnel's median quiz time: wall clock, or time on questions when
    /// the person left the tab for more than 30 minutes.
    fn quiz_ms(&self) -> Option<i64> {
        let wall = self.finished_at?.saturating_sub(self.started_at).max(0);
        if wall > 0 && wall <= DROP_IDLE_MS {
            return Some(wall);
        }
        let on_questions = self
            .steps
            .iter()
            .fold(0_i64, |acc, s| acc.saturating_add(s.latency_ms));
        Some(on_questions.min(DROP_IDLE_MS))
    }
}

/// Channel names in order of first appearance.
#[derive(Default)]
struct Channels {
    names: Vec<String>,
    index: HashMap<String, usize>,
}

impl Channels {
    fn id(&mut self, raw: Option<&str>) -> usize {
        let mut name = raw.unwrap_or("").trim().to_ascii_lowercase();
        if name.is_empty() {
            name.push_str("direct");
        }
        if let Some(&i) = self.index.get(&name) {
            return i;
        }
        self.names.push(name.clone());
        self.index.insert(name, self.names.len() - 1);
        self.names.len() - 1
    }
}

fn earliest<'a>(rows: impl Iterator<Item = (&'a str, i64)>) -> HashMap<&'a str, i64> {
    let mut out: HashMap<&str, i64> = HashMap::new();
    for (key, ts) in rows {
        let first = out.entry(key).or_insert(ts);
        *first = (*first).min(ts);
    }
    out
}

fn build_journeys<'a>(
    input: &OnboardingInput<'a>,
    questions: &[QuizQuestion],
    channels: &mut Channels,
) -> (Vec<Journey<'a>>, usize) {
    let mut visit_index: HashMap<&str, usize> = HashMap::with_capacity(input.visits.len());
    for (i, v) in input.visits.iter().enumerate() {
        visit_index
            .entry(v.visit_id.as_str())
            .and_modify(|prev_i| {
                let prev = &input.visits[*prev_i];
                if (v.started_at, v.visitor_id.as_str())
                    < (prev.started_at, prev.visitor_id.as_str())
                {
                    *prev_i = i;
                }
            })
            .or_insert(i);
    }
    let mut offer_index: HashMap<&str, usize> = HashMap::with_capacity(input.offers.len());
    for (i, o) in input.offers.iter().enumerate() {
        offer_index
            .entry(o.attempt_id.as_str())
            .and_modify(|prev_i| {
                let prev = &input.offers[*prev_i];
                if (o.offered_at, o.offer_id.as_str()) < (prev.offered_at, prev.offer_id.as_str()) {
                    *prev_i = i;
                }
            })
            .or_insert(i);
    }
    let ordered = earliest(
        input
            .orders
            .iter()
            .map(|o| (o.offer_id.as_str(), o.ordered_at)),
    );
    let read_checkout_events = input.checkout_starts.is_empty();
    let mut checkouts = if read_checkout_events {
        HashMap::new()
    } else {
        earliest(
            input
                .checkout_starts
                .iter()
                .map(|c| (c.offer_id.as_str(), c.started_at)),
        )
    };
    // Reading the result still counts as activity before an offer is claimed.
    let mut activity = HashMap::new();
    for e in input.events {
        if read_checkout_events && e.event_type == "checkout_started" {
            if let Some(id) = e.offer_id.as_deref().filter(|s| !s.is_empty()) {
                checkouts
                    .entry(id)
                    .and_modify(|prev| *prev = (*prev).min(e.occurred_at))
                    .or_insert(e.occurred_at);
            }
        } else if matches!(
            e.event_type.as_str(),
            "result_viewed"
                | "result_heatmap_tapped"
                | "result_details_toggled"
                | "preview_pattern_tapped"
                | "partner_link_shared"
        ) {
            if let Some(id) = e.visit_id.as_deref() {
                let last = activity.entry(id).or_insert(e.occurred_at);
                *last = (*last).max(e.occurred_at);
            }
        }
    }
    let repeats: HashSet<&str> = input
        .repeat_attempt_ids
        .iter()
        .map(String::as_str)
        .collect();

    let mut index: HashMap<&str, usize> = HashMap::with_capacity(input.visits.len());
    let mut all: Vec<Journey<'a>> = Vec::with_capacity(input.visits.len());
    // Q1 first, so the right Q2 branch is known before any Q2 row is read.
    for pass in 0..2 {
        for e in input.exposures {
            if (e.step_index == 0) != (pass == 0) || e.step_index > LAST_STEP {
                continue;
            }
            let i = match index.get(e.attempt_id.as_str()) {
                Some(&i) => i,
                None if pass == 0 => {
                    let visit = visit_index
                        .get(e.visit_id.as_str())
                        .and_then(|&v| input.visits.get(v));
                    index.insert(&e.attempt_id, all.len());
                    all.push(Journey {
                        attempt_id: &e.attempt_id,
                        visitor_id: &e.visitor_id,
                        channel: channels.id(visit.and_then(|v| v.utm_source.as_deref())),
                        started_at: e.shown_at,
                        last_activity: activity
                            .get(e.visit_id.as_str())
                            .copied()
                            .unwrap_or(e.shown_at),
                        steps: [StepSeen::default(); TOTAL_QUIZ_STEPS],
                        reached: 0,
                        finished_at: None,
                        offer: None,
                        checkout_at: None,
                        ordered_at: None,
                        idle: false,
                        mature: false,
                    });
                    all.len() - 1
                }
                None => continue,
            };
            let Some(j) = all.get_mut(i) else { continue };
            if e.step_index == 1
                && j.branch().and_then(|b| all_branch_keys().get(b).copied())
                    != Some(e.branch_key.as_str())
            {
                continue;
            }
            if pass == 0 {
                j.started_at = j.started_at.min(e.shown_at);
            }
            let last = e.answered_at.unwrap_or(e.shown_at);
            let answer = e.answer_index.filter(|_| e.answered_at.is_some());
            let latency_ms = e
                .latency_ms
                .unwrap_or_else(|| last.saturating_sub(e.shown_at))
                .max(0);
            let prefer_new = match j.steps[e.step_index].shown_at {
                None => true,
                Some(prev_shown) => {
                    let prev = &j.steps[e.step_index];
                    let new_key = (
                        e.answered_at.is_some(),
                        e.answered_at.unwrap_or(i64::MIN),
                        e.shown_at,
                        answer.unwrap_or(0),
                        latency_ms,
                    );
                    let prev_key = (
                        prev.answered_at.is_some(),
                        prev.answered_at.unwrap_or(i64::MIN),
                        prev_shown,
                        prev.answer.unwrap_or(0),
                        prev.latency_ms,
                    );
                    new_key > prev_key
                }
            };
            if prefer_new {
                j.steps[e.step_index] = StepSeen {
                    shown_at: Some(e.shown_at),
                    answered_at: e.answered_at,
                    answer,
                    latency_ms,
                    changed: None,
                };
            }
            j.reached = j.reached.max(e.step_index);
            j.last_activity = j.last_activity.max(e.shown_at).max(last);
        }
    }

    for c in input.answer_changes {
        let Some(j) = index
            .get(c.attempt_id.as_str())
            .and_then(|&i| all.get_mut(i))
        else {
            continue;
        };
        // A change to a Q2 branch the person later left belongs to no answer they gave.
        let slot = questions.iter().position(|q| q.key == c.question_key);
        let step = slot
            .filter(|&s| j.at_slot(s).is_some())
            .and_then(|s| Some(questions.get(s)?.step_index));
        if let Some(seen) = step.and_then(|s| j.steps.get_mut(s)) {
            let first = seen.changed.map_or(c.from_answer, |(first, _)| first);
            seen.changed = Some((first, c.to_answer));
        }
    }

    for j in &mut all {
        // A changed Q1 can leave Q7 intact while the new branch is unanswered.
        if j.steps.iter().all(|s| s.answered_at.is_some()) {
            j.finished_at = j.steps.iter().filter_map(|s| s.answered_at).max();
        }
        j.idle = input.now_ms.saturating_sub(j.last_activity) > DROP_IDLE_MS;
        if let Some(o) = offer_index
            .get(j.attempt_id)
            .and_then(|&i| input.offers.get(i))
        {
            j.offer = Some(o);
            j.ordered_at = ordered
                .get(o.offer_id.as_str())
                .copied()
                .filter(|&ts| ts >= o.offered_at);
            j.checkout_at = checkouts.get(o.offer_id.as_str()).copied().filter(|&ts| {
                ts >= o.offered_at
                    && ts.saturating_sub(o.offered_at) <= SEVEN_DAYS_MS
                    && j.ordered_at.is_none_or(|paid| ts <= paid)
            });
            j.mature = input.now_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS;
        }
    }

    // Rank claims first so an anonymous restart cannot displace a known person.
    let ranked = order(all.len(), &|a, b| {
        let (a, b) = (&all[a], &all[b]);
        (b.offer.is_some(), b.finished(), b.reached)
            .cmp(&(a.offer.is_some(), a.finished(), a.reached))
            .then(a.started_at.cmp(&b.started_at))
            .then_with(|| a.attempt_id.cmp(b.attempt_id))
    });
    let mut seen: HashSet<&str> = HashSet::with_capacity(all.len());
    let mut holders = HashSet::new();
    let mut keep = vec![false; all.len()];
    for i in ranked {
        let j = &all[i];
        let person = if j.visitor_id.is_empty() {
            j.attempt_id
        } else {
            j.visitor_id
        };
        keep[i] = if let Some(o) = j.offer {
            // Claims establish identity even when two people used one browser.
            seen.insert(person);
            holders.insert(o.person_id.as_str())
        } else {
            !repeats.contains(j.attempt_id) && seen.insert(person)
        };
    }
    // D1 already omits stitched repeats from both visits and exposures. Include
    // them once in the audit count without subtracting them from people again.
    let attempts = all.len()
        + repeats
            .iter()
            .filter(|id| !index.contains_key(**id))
            .count();
    let mut kept = keep.into_iter();
    all.retain(|_| kept.next().unwrap_or(false));
    (all, attempts)
}

// ---------------------------------------------------------------------------
// Analyses
// ---------------------------------------------------------------------------

struct SurvivalAccum {
    starts: usize,
    step_counts: [usize; TOTAL_QUIZ_STEPS],
    step_times: [Vec<i64>; TOTAL_QUIZ_STEPS],
    finished_times: Vec<i64>,
    claimed_times: Vec<i64>,
}

impl SurvivalAccum {
    fn new() -> Self {
        Self {
            starts: 0,
            step_counts: [0; TOTAL_QUIZ_STEPS],
            step_times: std::array::from_fn(|_| Vec::new()),
            finished_times: Vec::new(),
            claimed_times: Vec::new(),
        }
    }

    fn record(&mut self, j: &Journey<'_>, from_step: usize) {
        self.starts += 1;
        let since_start = |ts: i64| ts.saturating_sub(j.started_at).max(0);
        let finished = j.finished();
        for step in from_step..TOTAL_QUIZ_STEPS {
            if let Some(ts) = j.steps[step].shown_at {
                self.step_times[step].push(since_start(ts));
            }
            if finished || j.reached >= step {
                self.step_counts[step] += 1;
            }
        }
        if let Some(ts) = j.finished_at {
            self.finished_times.push(since_start(ts));
        }
        if let Some(o) = j.offer {
            self.claimed_times.push(since_start(o.offered_at));
        }
    }

    fn into_curve(self, branch_key: &str, from_step: usize) -> SurvivalCurve {
        let n = self.starts;
        let mut points = Vec::with_capacity(TOTAL_QUIZ_STEPS + 2 - from_step);
        for (step, (times, count)) in self
            .step_times
            .into_iter()
            .zip(self.step_counts)
            .enumerate()
            .skip(from_step)
        {
            points.push(SurvivalPoint {
                key: step_key(step),
                still_in: share((count, n)),
                time_to_reach: spread(times),
            });
        }
        for (key, times) in [
            ("finished", self.finished_times),
            ("claimed", self.claimed_times),
        ] {
            points.push(SurvivalPoint {
                key: key.to_string(),
                still_in: share((times.len(), n)),
                time_to_reach: spread(times),
            });
        }
        SurvivalCurve {
            branch_key: branch_key.to_string(),
            starts: n,
            points,
        }
    }
}

/// Everyone's curve, then one per Q2 branch starting at the branch's own question.
fn compute_survival(journeys: &[Journey<'_>]) -> Vec<SurvivalCurve> {
    let mut all = SurvivalAccum::new();
    let mut branches = [
        SurvivalAccum::new(),
        SurvivalAccum::new(),
        SurvivalAccum::new(),
        SurvivalAccum::new(),
    ];
    for j in journeys {
        if !j.claim_settled() {
            continue;
        }
        all.record(j, 0);
        if let Some(b) = j.branch() {
            if let Some(acc) = branches.get_mut(b) {
                acc.record(j, 1);
            }
        }
    }
    let mut curves = Vec::with_capacity(1 + branches.len());
    curves.push(all.into_curve("all", 0));
    for (key, acc) in all_branch_keys().into_iter().zip(branches) {
        curves.push(acc.into_curve(key, 1));
    }
    curves
}

const FLAG_CLAIM_SETTLED: u8 = 1 << 0;
const FLAG_CLAIMED: u8 = 1 << 1;
const FLAG_MATURE: u8 = 1 << 2;
const FLAG_BOUGHT: u8 = 1 << 3;

fn journey_outcome_flags(j: &Journey<'_>) -> u8 {
    let mut f = 0_u8;
    if j.claim_settled() {
        f |= FLAG_CLAIM_SETTLED;
    }
    if j.offer.is_some() {
        f |= FLAG_CLAIMED;
    }
    if j.mature {
        f |= FLAG_MATURE;
    }
    if j.bought_7d() {
        f |= FLAG_BOUGHT;
    }
    f
}

fn tally_outcome(claim: &mut [Tally; 2], buy: &mut [Tally; 2], flags: u8, in_group: bool) {
    let idx = usize::from(in_group);
    if flags & FLAG_CLAIM_SETTLED != 0 {
        add(&mut claim[idx], flags & FLAG_CLAIMED != 0);
    }
    if flags & FLAG_MATURE != 0 {
        add(&mut buy[idx], flags & FLAG_BOUGHT != 0);
    }
}

fn compute_hesitation(journeys: &[Journey<'_>], questions: &[QuizQuestion]) -> Vec<HesitationRow> {
    let num_slots = questions.len();
    let mut all_ms: Vec<Vec<i64>> = vec![Vec::new(); num_slots];
    let mut buyer_ms: Vec<Vec<i64>> = vec![Vec::new(); num_slots];
    let mut non_buyer_ms: Vec<Vec<i64>> = vec![Vec::new(); num_slots];
    let mut samples: Vec<Vec<(i64, u8)>> = vec![Vec::new(); num_slots];

    for j in journeys {
        let flags = journey_outcome_flags(j);
        let mature = flags & FLAG_MATURE != 0;
        let bought = flags & FLAG_BOUGHT != 0;
        for step in 0..TOTAL_QUIZ_STEPS {
            let Some(slot) = j.slot(step) else {
                continue;
            };
            if slot >= num_slots || j.steps[step].answer.is_none() {
                continue;
            }
            let ms = j.steps[step].latency_ms;
            all_ms[slot].push(ms);
            samples[slot].push((ms, flags));
            if mature {
                if bought {
                    buyer_ms[slot].push(ms);
                } else {
                    non_buyer_ms[slot].push(ms);
                }
            }
        }
    }

    questions
        .iter()
        .zip(all_ms)
        .zip(buyer_ms)
        .zip(non_buyer_ms)
        .zip(samples)
        .map(|((((q, all), buyers), non_buyers), slot_samples)| {
            let everyone = spread(all);
            let cutoff = everyone.median_ms;
            let mut claim = [(0, 0); 2];
            let mut buy = [(0, 0); 2];
            if let Some(c) = cutoff {
                for (ms, flags) in slot_samples {
                    tally_outcome(&mut claim, &mut buy, flags, ms > c);
                }
            }
            HesitationRow {
                question: question_ref(q),
                everyone,
                buyers: spread(buyers),
                non_buyers: spread(non_buyers),
                slow_above_ms: cutoff,
                claim_slow_vs_fast: compare(claim[1], claim[0]),
                buy_slow_vs_fast: compare(buy[1], buy[0]),
            }
        })
        .collect()
}

fn compute_second_thoughts(journeys: &[Journey<'_>], questions: &[QuizQuestion]) -> SecondThoughts {
    let num_slots = questions.len();
    let opt_lens: Vec<usize> = questions.iter().map(|q| q.options.len()).collect();
    let mut people: Tally = (0, 0);
    let mut changed: Vec<Tally> = vec![(0, 0); num_slots];
    let mut switches: Vec<Vec<usize>> = opt_lens.iter().map(|&n| vec![0_usize; n * n]).collect();
    let mut claims: Vec<[Tally; 2]> = vec![[(0, 0); 2]; num_slots];
    let mut buys: Vec<[Tally; 2]> = vec![[(0, 0); 2]; num_slots];

    for j in journeys {
        let flags = journey_outcome_flags(j);
        let has_q1 = j.steps[0].answer.is_some();
        let mut any_changed = false;
        for step in 0..TOTAL_QUIZ_STEPS {
            let Some(slot) = j.slot(step) else {
                continue;
            };
            if slot >= num_slots {
                continue;
            }
            let seen = &j.steps[step];
            if seen.answer.is_none() {
                continue;
            }
            let is_changed = seen.changed.is_some();
            if is_changed {
                any_changed = true;
            }
            add(&mut changed[slot], is_changed);
            if let Some((from, to)) = seen.changed {
                let n_opts = opt_lens[slot];
                if from != to && from < n_opts && to < n_opts {
                    switches[slot][from * n_opts + to] += 1;
                }
            }
            tally_outcome(&mut claims[slot], &mut buys[slot], flags, is_changed);
        }
        if has_q1 {
            add(&mut people, any_changed);
        }
    }

    let rows = questions
        .iter()
        .enumerate()
        .map(|(slot, q)| {
            let options = opt_lens[slot];
            let slot_switches = &switches[slot];
            let top = slot_switches
                .iter()
                .enumerate()
                .filter(|&(_, &cnt)| cnt >= MIN_PATH)
                .max_by(|(ia, ca), (ib, cb)| ca.cmp(cb).then_with(|| ib.cmp(ia)))
                .map(|(i, _)| i);
            SecondThoughtRow {
                question: question_ref(q),
                changed: share(changed[slot]),
                top_switch: top.map(|i| AnswerSwitch {
                    from_label: option_label(q, i / options),
                    to_label: option_label(q, i % options),
                    count: slot_switches[i],
                }),
                claim_changed_vs_kept: compare(claims[slot][1], claims[slot][0]),
                buy_changed_vs_kept: compare(buys[slot][1], buys[slot][0]),
            }
        })
        .collect();
    SecondThoughts {
        people: share(people),
        questions: rows,
    }
}

#[derive(Default, Clone, Copy)]
struct PaceGroupAccum {
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    people: usize,
    claimed: Tally,
    bought: Tally,
}

fn compute_pace(journeys: &[Journey<'_>]) -> Pace {
    let timed: Vec<(i64, u8)> = journeys
        .iter()
        .filter_map(|j| Some((j.quiz_ms()?, journey_outcome_flags(j))))
        .collect();
    let mut sorted: Vec<i64> = timed.iter().map(|t| t.0).collect();
    let n = sorted.len();
    let min_n = 3 * MIN_GROUP;
    let status = Status::from_n(n, min_n);
    if status.is_ready() {
        stable_sort(&mut sorted, &|a, b| a.cmp(b));
    }
    // Use the observations below each cut. Rounding an interpolated cut up to
    // the next millisecond can move a distinct observation into the wrong third.
    let cuts = status
        .is_ready()
        .then(|| (sorted[(n - 1) / 3], sorted[2 * (n - 1) / 3]));
    // Equal times always share a group.
    let group_of = |ms: i64| cuts.map(|(a, b)| usize::from(ms > a) + usize::from(ms > b));

    let mut accums = [PaceGroupAccum::default(); 3];
    let mut split_claim = [(0, 0); 2];
    let mut split_buy = [(0, 0); 2];
    for (ms, flags) in timed {
        let Some(g) = group_of(ms) else { continue };
        let acc = &mut accums[g];
        acc.people += 1;
        acc.from_ms = Some(acc.from_ms.map_or(ms, |prev| prev.min(ms)));
        acc.to_ms = Some(acc.to_ms.map_or(ms, |prev| prev.max(ms)));
        if flags & FLAG_CLAIM_SETTLED != 0 {
            add(&mut acc.claimed, flags & FLAG_CLAIMED != 0);
        }
        if flags & FLAG_MATURE != 0 {
            add(&mut acc.bought, flags & FLAG_BOUGHT != 0);
        }
        if g == 0 || g == 2 {
            tally_outcome(&mut split_claim, &mut split_buy, flags, g == 2);
        }
    }

    let groups = ["fast", "steady", "slow"]
        .into_iter()
        .zip(accums)
        .map(|(key, acc)| PaceGroup {
            key,
            from_ms: acc.from_ms,
            to_ms: acc.to_ms,
            people: acc.people,
            claimed: share(acc.claimed),
            bought: share(acc.bought),
        })
        .collect();
    Pace {
        n,
        min_n,
        status,
        groups,
        claim_slow_vs_fast: compare(split_claim[1], split_claim[0]),
        buy_slow_vs_fast: compare(split_buy[1], split_buy[0]),
    }
}

/// What each question tells us about buying, per minute it costs.
///
/// Uses only people whose price was drawn at random, so price cannot pose as signal. Measured
/// information is always above zero by luck alone, so the amount chance would produce
/// (Miller-Madow) is taken off before ranking.
fn compute_question_value(
    journeys: &[Journey<'_>],
    questions: &[QuizQuestion],
    hesitation: &[HesitationRow],
) -> Vec<QuestionValueRow> {
    let num_slots = questions.len();
    let mut left_by_slot: Vec<Tally> = vec![(0, 0); num_slots];
    let mut options_by_slot: Vec<Vec<Tally>> = questions
        .iter()
        .map(|q| vec![(0, 0); q.options.len()])
        .collect();

    for j in journeys {
        let settled = j.quiz_settled();
        let finished = j.finished();
        let is_rand_mature = j.mature && j.offer.is_some_and(|o| o.arm == "random_holdout");
        let bought = is_rand_mature && j.bought_7d();
        for step in 0..TOTAL_QUIZ_STEPS {
            let Some(slot) = j.slot(step) else {
                continue;
            };
            if slot >= num_slots {
                continue;
            }
            let seen = &j.steps[step];
            if seen.shown_at.is_none() {
                continue;
            }
            if settled || j.reached > step {
                add(&mut left_by_slot[slot], !finished && j.reached == step);
            }
            if is_rand_mature {
                if let Some(ans_tally) = seen.answer.and_then(|a| options_by_slot[slot].get_mut(a))
                {
                    add(ans_tally, bought);
                }
            }
        }
    }

    let mut voi_candidates: Vec<VoiProbeCandidate> = Vec::new();
    let mut rows: Vec<QuestionValueRow> = questions
        .iter()
        .enumerate()
        .zip(left_by_slot)
        .zip(options_by_slot)
        .map(|(((slot, q), left), options)| {
            // Largest answer group first.
            let by_size = order(options.len(), &|a, b| options[b].1.cmp(&options[a].1));
            let usable: Vec<Tally> = by_size
                .iter()
                .map(|&i| options[i])
                .filter(|t| t.1 >= MIN_GROUP)
                .collect();
            let ready = usable.len() >= 2;
            // Before it is ready, progress is how full the two largest groups are.
            let n: usize = if ready {
                usable.iter().map(|t| t.1).sum()
            } else {
                by_size
                    .iter()
                    .take(2)
                    .map(|&i| options[i].1.min(MIN_GROUP))
                    .sum()
            };
            let median_ms = hesitation.get(slot).and_then(|h| h.everyone.median_ms);

            let mut row = QuestionValueRow {
                question: question_ref(q),
                rank: None,
                median_ms,
                left_here: share(left),
                n,
                min_n: 2 * MIN_GROUP,
                status: if ready {
                    Status::Ready
                } else {
                    Status::Pending
                },
                answers_compared: usable.len(),
                measured_bits: None,
                noise_bits: None,
                signal_bits: None,
                bits_per_minute: None,
                q_value: None,
                signal_proven: false,
                advice: None,
                voi_cents_per_min: None,
                drop_adjusted_signal: None,
                p_value: 1.0,
            };
            if !ready {
                return row;
            }
            let total = n as f64;
            let bought: usize = usable.iter().map(|t| t.0).sum();
            let rate = bought as f64 / total;
            let df = usable.len().saturating_sub(1);
            let after_answer: f64 = usable
                .iter()
                .map(|&(k, m)| m as f64 / total * binary_entropy_bits(k as f64 / m as f64))
                .sum();
            let measured = (binary_entropy_bits(rate) - after_answer).max(0.0);
            // With no buyers (or only buyers) there is no variation for chance to act on.
            let noise = if rate > 0.0 && rate < 1.0 {
                df as f64 / (2.0 * total * std::f64::consts::LN_2)
            } else {
                0.0
            };
            let signal = (measured - noise).max(0.0);
            if rate > 0.0 && rate < 1.0 {
                let chi2: f64 = usable
                    .iter()
                    .map(|&(k, m)| {
                        let expected = m as f64 * rate;
                        (k as f64 - expected).powi(2) / (expected * (1.0 - rate))
                    })
                    .sum();
                row.p_value = chi_square_tail_small(chi2, df);
            }
            row.measured_bits = Some(tidy(measured));
            row.noise_bits = Some(tidy(noise));
            row.signal_bits = Some(tidy(signal));
            row.bits_per_minute = median_ms
                .filter(|&ms| ms > 0)
                .map(|ms| tidy(signal * MINUTE_MS as f64 / ms as f64));
            voi_candidates.push(VoiProbeCandidate {
                key: format!("{}:{}", row.question.question_key, row.question.branch_key),
                median_seconds: median_ms.map_or(8.0, |ms| (ms.max(100) as f64) / 1000.0),
                survival_rate: (1.0 - row.left_here.rate.unwrap_or(0.0)).clamp(0.0, 1.0),
                options: usable
                    .iter()
                    .map(|&(k, m)| ProbeOptionDist {
                        option_prob: m as f64 / total,
                        positive_rate: k as f64 / m as f64,
                    })
                    .collect(),
                margin_spread_cents: MARGIN_SPREAD_CENTS,
            });
            row
        })
        .collect();

    let voi_rankings = rank_probes_by_voi(&voi_candidates);

    let ready: Vec<usize> = (0..rows.len())
        .filter(|&i| rows[i].status.is_ready())
        .collect();
    let q = benjamini_hochberg(&ready.iter().map(|&i| rows[i].p_value).collect::<Vec<_>>());
    for (&i, q) in ready.iter().zip(q) {
        rows[i].q_value = Some(tidy(q));
        rows[i].signal_proven = q <= FDR_LIMIT && rows[i].signal_bits.is_some_and(|b| b > 0.0);
    }

    let mut ranked: Vec<usize> = ready
        .iter()
        .copied()
        .filter(|&i| rows[i].bits_per_minute.is_some())
        .collect();
    stable_sort(&mut ranked, &|&a, &b| {
        let v = |i: usize| rows[i].bits_per_minute.unwrap_or(0.0);
        v(b).total_cmp(&v(a))
    });
    for (rank, i) in ranked.into_iter().enumerate() {
        rows[i].rank = Some(rank + 1);
    }

    let mut times: Vec<i64> = rows.iter().filter_map(|r| r.median_ms).collect();
    stable_sort(&mut times, &|a, b| a.cmp(b));
    let typical_ms = percentile(&times, 50).unwrap_or(0) as f64;
    let leaves: Vec<f64> = rows.iter().filter_map(|r| r.left_here.rate).collect();
    let typical_leave = order(leaves.len(), &|a, b| leaves[a].total_cmp(&leaves[b]))
        .get(leaves.len() / 2)
        .map_or(0.0, |&i| leaves[i]);
    for i in ready {
        let r = &mut rows[i];
        let slow = r
            .median_ms
            .is_some_and(|ms| ms as f64 > typical_ms * SLOW_FACTOR);
        let leaky = r.left_here.rate.is_some_and(|l| l > typical_leave);
        // Q1 picks the Q2 branch, and Q7 is already the final question, so neither can move later.
        r.advice = Some(
            if !r.signal_proven
                && leaky
                && r.question.step_index > 1
                && r.question.step_index < LAST_STEP
            {
                QuestionAdvice::MoveLater
            } else if slow {
                QuestionAdvice::Shorten
            } else {
                QuestionAdvice::Keep
            },
        );
        let key = format!("{}:{}", r.question.question_key, r.question.branch_key);
        if let Some(voi_rank) = voi_rankings.iter().find(|rank| rank.key == key) {
            r.voi_cents_per_min = Some(tidy(voi_rank.voi_cents_per_min));
            r.drop_adjusted_signal = Some(tidy(voi_rank.drop_adjusted_signal));
        }
    }
    rows
}

const POOLED: &str = "other";

/// A path is five hexadecimal digits: Q1 branch, Q2 answer, quiz, claim, purchase; 0 means the
/// person was already gone.
type PathCode = u32;

const BRANCH: PathCode = 16;
const Q2: PathCode = 12;
const QUIZ: PathCode = 8;
const CLAIM: PathCode = 4;
const LEFT_AT_Q1: PathCode = 0xE;
const LEFT_AT_Q2: PathCode = 0xE;
const OTHER: PathCode = 0xF;
const POOL: PathCode = OTHER << BRANCH;

fn digit(code: PathCode, place: PathCode) -> PathCode {
    (code >> place) & 0xF
}

fn journey_path(j: &Journey<'_>) -> PathCode {
    let Some(branch) = j.branch() else {
        return LEFT_AT_Q1 << BRANCH;
    };
    let mut code = (branch as PathCode + 1) << BRANCH;
    let Some(answer) = j.steps[1].answer else {
        return code | (LEFT_AT_Q2 << Q2);
    };
    code |= (answer.min(8) as PathCode + 1) << Q2;
    if !j.finished() {
        return code | (2 << QUIZ);
    }
    code |= 1 << QUIZ;
    if j.offer.is_none() {
        return code | (2 << CLAIM);
    }
    // Early buyers wait with the rest of their week, or young offers would inflate buying.
    let end = match (j.mature, j.bought_7d()) {
        (false, _) => 3,
        (true, true) => 1,
        (true, false) => 2,
    };
    code | (1 << CLAIM) | end
}

/// `(code, count)` rows with one row per code.
type Counts = Vec<(PathCode, usize)>;

fn count_in(counts: &mut Counts, code: PathCode, n: usize) {
    match counts.iter_mut().find(|c| c.0 == code) {
        Some(c) => c.1 += n,
        None => counts.push((code, n)),
    }
}

/// Replace every path with fewer than `MIN_PATH` people by a coarser one: first the Q2 answer is
/// hidden, then the branch, then everything. A pool that is still small swallows the smallest
/// remaining path, so a rare path can never be worked out by subtraction.
fn pool_paths(mut paths: Counts) -> Counts {
    let coarser: [fn(PathCode) -> PathCode; 3] = [
        |p| {
            if matches!(digit(p, Q2), 0 | LEFT_AT_Q2) {
                p
            } else {
                p | (OTHER << Q2)
            }
        },
        |p| p | (OTHER << BRANCH),
        |_| POOL,
    ];
    for hide in coarser {
        if paths.iter().all(|&(_, n)| n >= MIN_PATH) {
            break;
        }
        let mut next = Counts::with_capacity(paths.len());
        for (path, n) in paths {
            count_in(&mut next, if n < MIN_PATH { hide(path) } else { path }, n);
        }
        paths = next;
    }
    while let Some(i) = paths.iter().position(|p| p.0 == POOL && p.1 < MIN_PATH) {
        let smallest = (0..paths.len())
            .filter(|&k| k != i)
            .min_by_key(|&k| (paths[k].1, paths[k].0));
        let Some(k) = smallest else { break };
        paths[i].1 += paths[k].1;
        paths.swap_remove(k);
    }
    paths
}

/// The drawing node a path passes in each column. Q2 answers belong to their branch; later stages
/// are shared by every branch.
fn path_nodes(path: PathCode) -> Vec<PathCode> {
    let mut nodes = vec![0];
    for (column, place) in [BRANCH, Q2, QUIZ, CLAIM, 0].into_iter().enumerate() {
        let d = digit(path, place);
        if d == 0 {
            break;
        }
        let owner = if place == Q2 { digit(path, BRANCH) } else { 0 };
        nodes.push(((column as PathCode + 1) << 8) | (owner << 4) | d);
    }
    nodes
}

/// `(id, label)` of a drawing node.
fn node_name(node: PathCode, questions: &[QuizQuestion]) -> (String, String) {
    let (owner, d) = (digit(node, 4), digit(node, 0));
    let branch = |d: PathCode| {
        (d as usize)
            .checked_sub(1)
            .and_then(|b| all_branch_keys().get(b).copied())
            .unwrap_or(POOLED)
    };
    let (id, label) = match (node >> 8, d) {
        (0, _) => ("start", "Started"),
        (1, LEFT_AT_Q1) => ("left_at_q1", "Left at Q1"),
        (1, OTHER) => (POOLED, "Other paths"),
        (1, _) => {
            let label = questions
                .first()
                .map_or_else(String::new, |q| option_label(q, d as usize - 1));
            return (branch(d).to_string(), label);
        }
        (2, _) => {
            let (key, label) = match (d, questions.get(owner as usize)) {
                (LEFT_AT_Q2, _) => ("left_at_q2".to_string(), "Left at Q2".to_string()),
                (OTHER, _) | (_, None) => (POOLED.to_string(), "Other answers".to_string()),
                (_, Some(q)) => ((d - 1).to_string(), option_label(q, d as usize - 1)),
            };
            return (format!("{}:{key}", branch(owner)), label);
        }
        (3, 1) => ("finished", "Finished quiz"),
        (3, _) => ("left_later", "Left after Q2"),
        (4, 1) => ("claimed", "Claimed offer"),
        (4, _) => ("no_claim", "Did not claim"),
        (_, 1) => ("bought", "Bought within 7 days"),
        (_, 2) => ("did_not_buy", "Did not buy"),
        _ => ("offer_under_7_days", "Offer under 7 days old"),
    };
    (id.to_string(), label.to_string())
}

fn compute_paths(journeys: &[Journey<'_>], questions: &[QuizQuestion]) -> PathMap {
    let mut raw = Counts::new();
    let mut n = 0;
    for j in journeys.iter().filter(|j| j.claim_settled()) {
        count_in(&mut raw, journey_path(j), 1);
        n += 1;
    }
    let status = Status::from_n(n, MIN_GROUP);
    let paths = if status.is_ready() {
        pool_paths(raw)
    } else {
        Counts::new()
    };

    let id = |node: PathCode| node_name(node, questions).0;
    let mut nodes = Counts::new();
    let mut links = Counts::new();
    for &(path, count) in &paths {
        let on_path = path_nodes(path);
        for (i, &node) in on_path.iter().enumerate() {
            count_in(&mut nodes, node, count);
            if let Some(&next) = on_path.get(i + 1) {
                count_in(&mut links, (node << 16) | next, count);
            }
        }
    }
    let by_code = |c: &Counts| order(c.len(), &|a, b| c[a].0.cmp(&c[b].0));
    let top = order(paths.len(), &|a, b| {
        paths[b]
            .1
            .cmp(&paths[a].1)
            .then(paths[a].0.cmp(&paths[b].0))
    });
    PathMap {
        n,
        min_n: MIN_GROUP,
        status,
        nodes: by_code(&nodes)
            .into_iter()
            .map(|i| {
                let (node, count) = nodes[i];
                let (id, label) = node_name(node, questions);
                PathNode {
                    id,
                    column: (node >> 8) as usize,
                    label,
                    count,
                }
            })
            .collect(),
        links: by_code(&links)
            .into_iter()
            .map(|i| PathLink {
                from: id(links[i].0 >> 16),
                to: id(links[i].0 & 0xFFFF),
                count: links[i].1,
            })
            .collect(),
        top_paths: top
            .into_iter()
            .take(10)
            .filter_map(|i| {
                let (path, count) = paths[i];
                let interval = wilson_95(count, n)?;
                Some(PathRow {
                    node_ids: path_nodes(path).into_iter().skip(1).map(id).collect(),
                    count,
                    share: tidy(interval.rate),
                    ci_low: tidy(interval.low),
                    ci_high: tidy(interval.high),
                })
            })
            .collect(),
    }
}

/// Starts per recorded view overall, plus channel tallies old enough to count a loss.
fn landing_tallies(
    input: &OnboardingInput<'_>,
    journeys: &[Journey<'_>],
    channels: &mut Channels,
) -> Option<(Tally, Vec<Tally>)> {
    let mut settled = vec![(0, 0); channels.names.len()];
    let total = match input.landing {
        LandingSource::Visits => {
            let started: HashSet<&str> = journeys.iter().map(|j| j.visitor_id).collect();
            let mut earliest_visit: HashMap<&str, &RecordVisit> =
                HashMap::with_capacity(input.visits.len());
            for v in input.visits {
                earliest_visit
                    .entry(v.visitor_id.as_str())
                    .and_modify(|prev| {
                        if (v.started_at, v.visit_id.as_str())
                            < (prev.started_at, prev.visit_id.as_str())
                        {
                            *prev = v;
                        }
                    })
                    .or_insert(v);
            }
            let total_views = earliest_visit.len();
            for v in earliest_visit.into_values() {
                let channel = channels.id(v.utm_source.as_deref());
                settled.resize(channels.names.len(), (0, 0));
                let hit = started.contains(v.visitor_id.as_str());
                if hit || input.now_ms.saturating_sub(v.started_at) > DROP_IDLE_MS {
                    add(&mut settled[channel], hit);
                }
            }
            (started.len(), total_views)
        }
        LandingSource::Counter(counter) => {
            let counter = counter?;
            let mut views = 0;
            for c in &counter.by_source {
                let channel = channels.id(Some(&c.source));
                settled.resize(channels.names.len(), (0, 0));
                settled[channel].1 += c.settled_views;
                views += c.views;
            }
            let mut starts = 0;
            for j in journeys
                .iter()
                .filter(|j| j.started_at >= counter.recorded_since)
            {
                starts += 1;
                if j.started_at < counter.settled_before {
                    settled[j.channel].0 += 1;
                }
            }
            (starts, views)
        }
    };
    // Direct links and blocked counters can leave more starts than views.
    // An inconsistent denominator cannot support a rate or an inferred loss.
    for t in &mut settled {
        if t.0 > t.1 {
            *t = (0, 0);
        }
    }
    Some((total, settled))
}

fn compute_channels(
    journeys: &[Journey<'_>],
    channels: &Channels,
    landing: Option<&[Tally]>,
) -> Vec<ChannelRow> {
    const STEPS: usize = TOTAL_QUIZ_STEPS + 2; // landing, q1..q7, claim
    let mut people = vec![0_usize; channels.names.len()];
    for j in journeys {
        people[j.channel] += 1;
    }
    for (size, t) in people.iter_mut().zip(landing.unwrap_or_default()) {
        *size = (*size).max(t.1);
    }
    // Largest channels keep their name; the rest share one last row.
    let shown: Vec<usize> = order(people.len(), &|a, b| {
        people[b]
            .cmp(&people[a])
            .then_with(|| channels.names[a].cmp(&channels.names[b]))
    })
    .into_iter()
    .filter(|&c| people[c] >= MIN_PATH && channels.names[c] != POOLED)
    .take(MAX_CHANNELS)
    .collect();
    let other = shown.len();
    let mut row_of = vec![other; people.len()];
    for (row, &c) in shown.iter().enumerate() {
        row_of[c] = row;
    }
    let mut names: Vec<&str> = shown.iter().map(|&c| channels.names[c].as_str()).collect();

    let mut left = vec![[(0_usize, 0_usize); STEPS]; other + 1];
    let mut starts = vec![0_usize; other + 1];
    for (&row, &(started, views)) in row_of.iter().zip(landing.unwrap_or_default()) {
        left[row][0].0 += views.saturating_sub(started);
        left[row][0].1 += views;
    }
    for j in journeys {
        let r = row_of[j.channel];
        starts[r] += 1;
        for step in 0..=j.reached {
            let gone = !j.finished() && step == j.reached;
            if !gone || j.idle {
                add(&mut left[r][step + 1], gone);
            }
        }
        if j.finished() && j.claim_settled() {
            add(&mut left[r][STEPS - 1], j.offer.is_none());
        }
    }
    if starts[other] > 0 || left[other][0].1 > 0 {
        names.push(POOLED);
    }

    let mut totals = [(0_usize, 0_usize); STEPS];
    for cells in &left {
        for (t, c) in totals.iter_mut().zip(cells) {
            t.0 += c.0;
            t.1 += c.1;
        }
    }
    let mut table: Vec<Vec<Comparison>> = left
        .iter()
        .take(names.len())
        .map(|cells| {
            cells
                .iter()
                .zip(&totals)
                .map(|(&c, t)| compare(c, (t.0.saturating_sub(c.0), t.1.saturating_sub(c.1))))
                .collect()
        })
        .collect();
    adjust(table.iter_mut().flatten().collect());

    names
        .into_iter()
        .zip(table)
        .enumerate()
        .map(|(i, (channel, cells))| {
            let steps: Vec<ChannelStep> = cells
                .into_iter()
                .enumerate()
                .map(|(s, c)| ChannelStep {
                    step_key: match s {
                        0 => "landing".to_string(),
                        s if s == STEPS - 1 => "claim".to_string(),
                        s => step_key(s - 1),
                    },
                    left: c.group,
                    vs_others_pp: c.diff_pp,
                    vs_others_low_pp: c.ci_low_pp,
                    vs_others_high_pp: c.ci_high_pp,
                    q_value: c.q_value,
                    verdict: c.verdict,
                })
                .collect();
            ChannelRow {
                channel: channel.to_string(),
                starts: starts[i],
                worst_step_key: worst_step(&steps).map(|s| s.step_key.clone()),
                steps,
            }
        })
        .collect()
}

/// The step where a channel loses clearly more people than the other channels do.
fn worst_step(steps: &[ChannelStep]) -> Option<&ChannelStep> {
    steps
        .iter()
        .filter(|s| s.verdict == Some(Verdict::Higher))
        .max_by(|a, b| {
            let v = |s: &ChannelStep| s.vs_others_pp.unwrap_or(0.0);
            v(a).total_cmp(&v(b))
                .then_with(|| b.step_key.cmp(&a.step_key))
        })
}

const GAP_EDGES_MS: [i64; 7] = [
    MINUTE_MS,
    5 * MINUTE_MS,
    30 * MINUTE_MS,
    2 * HOUR_MS,
    24 * HOUR_MS,
    72 * HOUR_MS,
    168 * HOUR_MS,
];

#[derive(Default)]
struct GapAccum {
    moved: Tally,
    still_open: usize,
    times: Vec<i64>,
    counts: [usize; GAP_EDGES_MS.len() + 1],
}

impl GapAccum {
    fn record(&mut self, settled: bool, moved_on: bool, ms: Option<i64>) {
        if !settled {
            self.still_open += usize::from(!moved_on);
            return;
        }
        add(&mut self.moved, moved_on);
        if let Some(ms) = ms.filter(|_| moved_on).map(|ms| ms.max(0)) {
            self.times.push(ms);
            self.counts[GAP_EDGES_MS.partition_point(|&edge| edge < ms)] += 1;
        }
    }

    fn into_row(self, key: &'static str, from: &'static str, to: &'static str) -> GapRow {
        GapRow {
            key,
            from,
            to,
            stalled: self.moved.1.saturating_sub(self.moved.0),
            moved_on: share(self.moved),
            still_open: self.still_open,
            time: spread(self.times),
            buckets: self
                .counts
                .into_iter()
                .enumerate()
                .map(|(i, count)| GapBucket {
                    up_to_ms: GAP_EDGES_MS.get(i).copied(),
                    count,
                })
                .collect(),
        }
    }
}

fn compute_gaps(journeys: &[Journey<'_>]) -> Vec<GapRow> {
    let since = |from: Option<i64>, to: Option<i64>| Some(to?.saturating_sub(from?));
    let mut quiz_to_claim = GapAccum::default();
    let mut claim_to_checkout = GapAccum::default();
    let mut checkout_to_paid = GapAccum::default();

    for j in journeys {
        if j.finished() {
            quiz_to_claim.record(
                j.claim_settled(),
                j.offer.is_some(),
                since(j.finished_at, j.offer.map(|o| o.offered_at)),
            );
        }
        // Paying proves checkout was opened, even if the opening itself was not logged.
        let bought = j.bought_7d();
        let checked_out = j.checkout_at.is_some() || bought;
        if let Some(o) = j.offer {
            claim_to_checkout.record(
                j.mature,
                checked_out,
                since(Some(o.offered_at), j.checkout_at),
            );
        }
        if checked_out {
            checkout_to_paid.record(j.mature, bought, since(j.checkout_at, j.ordered_at));
        }
    }

    vec![
        quiz_to_claim.into_row("quiz_to_claim", "finished", "claimed"),
        claim_to_checkout.into_row("claim_to_checkout", "claimed", "checkout"),
        checkout_to_paid.into_row("checkout_to_paid", "checkout", "bought"),
    ]
}

fn compute_arrivals(journeys: &[Journey<'_>]) -> Arrivals {
    // starts, (finished, settled)
    let mut grid = [[(0_usize, (0_usize, 0_usize)); 24]; 7];
    for j in journeys {
        let (day, hour) = pacific_day_hour(j.started_at);
        let cell = &mut grid[day][hour];
        cell.0 += 1;
        if j.quiz_settled() {
            add(&mut cell.1, j.finished());
        }
    }
    let slot = |index: usize, cells: &mut dyn Iterator<Item = (usize, Tally)>| {
        let (starts, done) = cells.fold((0, (0, 0)), |acc, c| {
            (acc.0 + c.0, (acc.1 .0 + c.1 .0, acc.1 .1 + c.1 .1))
        });
        ArrivalSlot {
            index,
            starts,
            finished: share(done),
        }
    };
    let hours: Vec<ArrivalSlot> = (0..24)
        .map(|h| slot(h, &mut grid.iter().map(|day| day[h])))
        .collect();
    let days: Vec<ArrivalSlot> = grid
        .iter()
        .enumerate()
        .map(|(d, row)| slot(d, &mut row.iter().copied()))
        .collect();

    let n = journeys.len();
    let status = Status::from_n(n, MIN_ARRIVALS);
    let expected = n as f64 / 24.0;
    let p = status.is_ready().then(|| {
        let chi2 = hours
            .iter()
            .map(|h| (h.starts as f64 - expected).powi(2) / expected)
            .sum();
        chi_square_tail_large(chi2, 23)
    });
    let follows = p.map(|p| p <= FDR_LIMIT);
    let busiest = hours
        .iter()
        .max_by(|a, b| a.starts.cmp(&b.starts).then(b.index.cmp(&a.index)))
        .map(|h| h.index);
    Arrivals {
        timezone: "America/Los_Angeles",
        timezone_label: "PT",
        n,
        min_n: MIN_ARRIVALS,
        status,
        pattern_p_value: p.map(tidy),
        follows_clock: follows,
        busiest_hour: busiest.filter(|_| follows == Some(true)),
        hours,
        days,
        cells: grid
            .iter()
            .enumerate()
            .flat_map(|(day, row)| {
                row.iter()
                    .enumerate()
                    .map(move |(hour, &(starts, (finished, settled)))| {
                        let done = share((finished, settled));
                        ArrivalCell {
                            day,
                            hour,
                            starts,
                            n: settled,
                            finish_rate: done.rate,
                            ci_low: done.ci_low,
                            ci_high: done.ci_high,
                            status: done.status,
                        }
                    })
            })
            .collect(),
    }
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

fn finding(kind: &'static str, unit: &'static str, n: usize, min_n: usize) -> Finding {
    Finding {
        kind,
        subject_key: None,
        subject_label: None,
        segment_key: None,
        value: None,
        ci_low: None,
        ci_high: None,
        unit,
        n,
        min_n,
        status: Status::Pending,
        detected: false,
        exploratory: kind == "behaviour_signal",
    }
}

fn behaviour_tests<'a>(
    hesitation: &'a [HesitationRow],
    second: &'a SecondThoughts,
    pace: &'a Pace,
) -> Vec<(&'static str, &'a str, &'a str, &'a Comparison)> {
    let mut out = Vec::new();
    for h in hesitation {
        let (key, title) = (h.question.question_key.as_str(), h.question.title.as_str());
        out.push(("slow_answer_claim", key, title, &h.claim_slow_vs_fast));
        out.push(("slow_answer_buy", key, title, &h.buy_slow_vs_fast));
    }
    for s in &second.questions {
        let (key, title) = (s.question.question_key.as_str(), s.question.title.as_str());
        out.push(("changed_answer_claim", key, title, &s.claim_changed_vs_kept));
        out.push(("changed_answer_buy", key, title, &s.buy_changed_vs_kept));
    }
    let label = "Whole quiz";
    out.push(("slow_quiz_claim", "quiz", label, &pace.claim_slow_vs_fast));
    out.push(("slow_quiz_buy", "quiz", label, &pace.buy_slow_vs_fast));
    out
}

fn compute_findings(r: &OnboardingReport) -> Vec<Finding> {
    let mut leak = finding("quiz_leak", "share", 0, MIN_GROUP);
    // Most people lost, not the highest rate: a small branch tops a rate ranking by luck.
    let worst = r.question_value.iter().rev().max_by_key(|q| {
        let left = &q.left_here;
        (left.status.is_ready(), left.count, left.n)
    });
    if let Some(q) = worst {
        leak.n = q.left_here.n;
        leak.status = q.left_here.status;
        if q.left_here.status.is_ready() && q.left_here.count > 0 {
            leak.detected = true;
            leak.subject_key = Some(q.question.question_key.clone());
            leak.subject_label = Some(q.question.title.clone());
            leak.value = q.left_here.rate;
            leak.ci_low = q.left_here.ci_low;
            leak.ci_high = q.left_here.ci_high;
        }
    }

    let mut stall = finding("stall", "share", 0, MIN_GROUP);
    if let Some(g) = r
        .gaps
        .iter()
        .filter(|g| g.moved_on.status.is_ready())
        .max_by(|a, b| {
            let rate_of = |g: &GapRow| g.moved_on.rate.unwrap_or(-1.0);
            rate_of(b)
                .total_cmp(&rate_of(a))
                .then_with(|| a.moved_on.n.cmp(&b.moved_on.n))
        })
    {
        let s = share((g.stalled, g.moved_on.n));
        stall.n = s.n;
        stall.status = s.status;
        if s.count > 0 {
            stall.detected = true;
            stall.subject_key = Some(g.key.to_string());
            stall.subject_label = Some(format!("{} to {}", g.from, g.to));
            stall.value = s.rate;
            stall.ci_low = s.ci_low;
            stall.ci_high = s.ci_high;
        }
    } else if let Some(g) = r.gaps.first() {
        stall.n = g.moved_on.n;
    }

    let mut best = finding(
        "best_question",
        "bits_per_minute",
        r.question_value.iter().map(|q| q.n).max().unwrap_or(0),
        2 * MIN_GROUP,
    );
    if r.question_value.iter().any(|q| q.status.is_ready()) {
        best.status = Status::Ready;
        if let Some(q) = r
            .question_value
            .iter()
            .filter(|q| q.signal_proven && q.bits_per_minute.is_some())
            .min_by_key(|q| q.rank)
        {
            best.detected = true;
            best.n = q.n;
            best.subject_key = Some(q.question.question_key.clone());
            best.subject_label = Some(q.question.title.clone());
            best.value = q.bits_per_minute;
        }
    }

    // Progress: the smaller side of the best-filled "this channel against the rest" comparison.
    let people_at = |s: usize| {
        r.channels
            .iter()
            .filter_map(move |c| Some(c.steps.get(s)?.left.n))
    };
    let progress = (0..TOTAL_QUIZ_STEPS + 2)
        .flat_map(|s| {
            let total: usize = people_at(s).sum();
            people_at(s).map(move |n| n.min(total.saturating_sub(n)))
        })
        .max()
        .unwrap_or(0);
    let mut channel = finding("channel_leak", "pp", progress, MIN_GROUP);
    if r.channels
        .iter()
        .any(|c| c.steps.iter().any(|s| s.verdict.is_some()))
    {
        channel.status = Status::Ready;
        let worst = r
            .channels
            .iter()
            .filter_map(|c| Some((c, worst_step(&c.steps)?)))
            .max_by(|a, b| {
                let v = |s: &ChannelStep| s.vs_others_pp.unwrap_or(0.0);
                v(a.1)
                    .total_cmp(&v(b.1))
                    .then_with(|| b.0.channel.cmp(&a.0.channel))
            });
        if let Some((c, s)) = worst {
            channel.detected = true;
            channel.n = s.left.n;
            channel.subject_key = Some(c.channel.clone());
            channel.subject_label = Some(c.channel.clone());
            channel.segment_key = Some(s.step_key.clone());
            channel.value = s.vs_others_pp;
            channel.ci_low = s.vs_others_low_pp;
            channel.ci_high = s.vs_others_high_pp;
        }
    }

    let tests = behaviour_tests(&r.hesitation, &r.second_thoughts, &r.pace);
    let smaller = |c: &Comparison| c.group.n.min(c.reference.n);
    let mut behaviour = finding(
        "behaviour_signal",
        "pp",
        tests.iter().map(|t| smaller(t.3)).max().unwrap_or(0),
        MIN_GROUP,
    );
    if tests.iter().any(|t| t.3.status.is_ready()) {
        behaviour.status = Status::Ready;
        // Bonferroni across all planned claim and purchase comparisons remains
        // valid when the same people occur in many cohorts. Tables retain BH.
        let headline_limit = FDR_LIMIT / tests.len() as f64;
        let strongest = tests
            .iter()
            .filter(|t| t.3.p_value <= headline_limit)
            .filter(|t| matches!(t.3.verdict, Some(Verdict::Higher | Verdict::Lower)))
            .min_by(|a, b| {
                a.3.p_value
                    .total_cmp(&b.3.p_value)
                    .then_with(|| {
                        b.3.diff_pp
                            .map_or(0.0, f64::abs)
                            .total_cmp(&a.3.diff_pp.map_or(0.0, f64::abs))
                    })
                    .then_with(|| a.0.cmp(b.0))
                    .then_with(|| a.1.cmp(b.1))
            });
        if let Some((segment, key, label, c)) = strongest {
            behaviour.detected = true;
            behaviour.n = c.group.n + c.reference.n;
            behaviour.subject_key = Some((*key).to_string());
            behaviour.subject_label = Some((*label).to_string());
            behaviour.segment_key = Some((*segment).to_string());
            behaviour.value = c.diff_pp;
            behaviour.ci_low = c.ci_low_pp;
            behaviour.ci_high = c.ci_high_pp;
        }
    }
    vec![leak, stall, best, channel, behaviour]
}

pub fn compute_onboarding(input: &OnboardingInput<'_>) -> OnboardingReport {
    let synthetic = input.offers.iter().any(|o| o.is_synthetic);
    let failed = crate::analysis::compute_srm(input.offers).randomization() == CheckStatus::Failed
        || !crate::proof::valid_draw(input.offers, synthetic);
    onboarding_report(input, failed)
}

fn onboarding_report(input: &OnboardingInput<'_>, split_failed: bool) -> OnboardingReport {
    let questions = slot_questions();
    let mut channels = Channels::default();
    let (journeys, attempts) = build_journeys(input, &questions, &mut channels);

    let mut hesitation = compute_hesitation(&journeys, &questions);
    let mut second_thoughts = compute_second_thoughts(&journeys, &questions);
    let mut pace = compute_pace(&journeys);
    // All behaviour tests form one family, so a lucky one cannot pass on its own.
    let mut family: Vec<&mut Comparison> = Vec::new();
    for h in &mut hesitation {
        family.push(&mut h.claim_slow_vs_fast);
        family.push(&mut h.buy_slow_vs_fast);
    }
    for s in &mut second_thoughts.questions {
        family.push(&mut s.claim_changed_vs_kept);
        family.push(&mut s.buy_changed_vs_kept);
    }
    family.push(&mut pace.claim_slow_vs_fast);
    family.push(&mut pace.buy_slow_vs_fast);
    adjust(family);

    let landing = landing_tallies(input, &journeys, &mut channels);
    let (starts, views) = landing.as_ref().map_or((0, 0), |(total, _)| *total);
    let recorded_since = match input.landing {
        LandingSource::Visits => None,
        LandingSource::Counter(c) => c.map(|c| c.recorded_since),
    };
    let mut question_value = compute_question_value(&journeys, &questions, &hesitation);
    if split_failed {
        for q in &mut question_value {
            q.signal_proven = false;
            q.advice = None;
        }
    }

    let mut in_progress = 0_usize;
    let mut finished = 0_usize;
    let mut claimed = 0_usize;
    let mut mature_offers = 0_usize;
    let mut bought_7d = 0_usize;
    for j in &journeys {
        if !j.claim_settled() {
            in_progress += 1;
        }
        if j.finished() {
            finished += 1;
        }
        if j.offer.is_some() {
            claimed += 1;
        }
        if j.mature {
            mature_offers += 1;
            if j.bought_7d() {
                bought_7d += 1;
            }
        }
    }

    let mut report = OnboardingReport {
        minimums: Minimums {
            group: MIN_GROUP,
            arrival_cell: MIN_CELL,
            path: MIN_PATH,
            arrival_pattern: MIN_ARRIVALS,
        },
        basis: Basis {
            attempts,
            people: journeys.len(),
            extra_attempts_excluded: attempts.saturating_sub(journeys.len()),
            in_progress,
            finished,
            claimed,
            mature_offers,
            bought_7d,
        },
        findings: Vec::new(),
        landing: Landing {
            recorded: landing.is_some(),
            recorded_since,
            views,
            started: share(if starts <= views {
                (starts, views)
            } else {
                (0, 0)
            }),
        },
        survival: compute_survival(&journeys),
        hesitation,
        second_thoughts,
        pace,
        question_value,
        paths: compute_paths(&journeys, &questions),
        channels: compute_channels(
            &journeys,
            &channels,
            landing
                .as_ref()
                .map(|(_, by_channel)| by_channel.as_slice()),
        ),
        gaps: compute_gaps(&journeys),
        arrivals: compute_arrivals(&journeys),
    };
    report.findings = compute_findings(&report);
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{generate_synthetic_dataset, simulate_answer_changes, SegmentKey};
    use std::collections::BTreeMap;

    const NOW: i64 = 1_790_000_000_000;
    const DAY: i64 = 24 * HOUR_MS;

    #[derive(Default)]
    struct World {
        visits: Vec<RecordVisit>,
        exposures: Vec<RecordExposure>,
        offers: Vec<RecordOffer>,
        orders: Vec<RecordOrder>,
        events: Vec<RecordEvent>,
        changes: Vec<AnswerChange>,
        checkouts: Vec<CheckoutStart>,
        repeats: Vec<String>,
        landing: Option<LandingViews>,
    }

    impl World {
        /// One attempt: every answer in order, then the next question shown but not answered.
        fn attempt(
            &mut self,
            id: &str,
            visitor: &str,
            source: &str,
            start: i64,
            ms: i64,
            answers: &[usize],
        ) {
            self.visits.push(RecordVisit {
                visit_id: id.to_string(),
                visitor_id: visitor.to_string(),
                started_at: start,
                utm_source: Some(source.to_string()),
                utm_medium: None,
                utm_campaign: None,
                utm_content: None,
                ad_id: None,
                referrer: None,
                is_synthetic: false,
            });
            let mut at = start;
            for step in 0..TOTAL_QUIZ_STEPS.min(answers.len() + 1) {
                let Some(q) = question_for_step(step, answers.first().copied()) else {
                    continue;
                };
                let answer = answers.get(step).copied();
                self.exposures.push(RecordExposure {
                    attempt_id: id.to_string(),
                    visit_id: id.to_string(),
                    visitor_id: visitor.to_string(),
                    step_index: step,
                    question_key: q.key,
                    branch_key: q.branch_key,
                    shown_at: at,
                    answered_at: answer.map(|_| at + ms),
                    answer_index: answer,
                    latency_ms: answer.map(|_| ms),
                    is_synthetic: false,
                });
                at += ms;
            }
        }

        fn offer(&mut self, attempt: &str, arm: &str, at: i64, bought_after: Option<i64>) {
            let offer_id = format!("offer-{attempt}");
            self.offers.push(RecordOffer {
                offer_id: offer_id.clone(),
                attempt_id: attempt.to_string(),
                visit_id: attempt.to_string(),
                person_id: format!("person-{attempt}"),
                email: String::new(),
                offer_code: String::new(),
                arm: arm.to_string(),
                discount_cents: 600,
                list_price_cents: 2500,
                final_price_cents: 1900,
                propensity_score: 1.0 / 3.0,
                policy_version: "v1".to_string(),
                segment_key: SegmentKey::CuriousBrowser,
                answers: BTreeMap::new(),
                offered_at: at,
                reminder_opt_in: false,
                unsubscribed: false,
                reminder_status: String::new(),
                is_exploration: false,
                is_retake_return: false,
                is_synthetic: false,
            });
            if let Some(after) = bought_after {
                self.orders.push(RecordOrder {
                    order_id: format!("order-{attempt}"),
                    offer_id,
                    person_id: format!("person-{attempt}"),
                    visit_id: attempt.to_string(),
                    offer_code: String::new(),
                    list_price_cents: 2500,
                    discount_cents: 600,
                    net_paid_cents: 1900,
                    cogs_cents: 1000,
                    ordered_at: at + after,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }

        // Controlled cohorts deliberately have only holdout people. Exercise the
        // real randomization check separately with the same input.
        fn report(&self) -> OnboardingReport {
            let r = onboarding_report(&self.input(), false);
            check_invariants(&r);
            r
        }

        fn input(&self) -> OnboardingInput<'_> {
            OnboardingInput {
                now_ms: NOW,
                visits: &self.visits,
                exposures: &self.exposures,
                offers: &self.offers,
                orders: &self.orders,
                events: &self.events,
                answer_changes: &self.changes,
                checkout_starts: &self.checkouts,
                repeat_attempt_ids: &self.repeats,
                landing: LandingSource::Counter(self.landing.as_ref()),
            }
        }
    }

    fn check_share(s: &Share) {
        assert!(s.count <= s.n, "{s:?}");
        assert_eq!(s.status.is_ready(), s.n >= MIN_GROUP);
        assert_eq!(s.rate.is_some(), s.status.is_ready());
        if let (Some(r), Some(lo), Some(hi)) = (s.rate, s.ci_low, s.ci_high) {
            assert!(0.0 <= lo && lo <= r && r <= hi && hi <= 1.0, "{s:?}");
        }
    }

    /// Holds for any input at all.
    fn check_invariants(r: &OnboardingReport) {
        let text = format!("{r:?}");
        assert!(!text.contains("NaN") && !text.contains("(inf") && !text.contains("(-inf"));

        let b = &r.basis;
        assert_eq!(b.attempts, b.people + b.extra_attempts_excluded);
        assert!(b.bought_7d <= b.mature_offers && b.mature_offers <= b.claimed);
        assert_eq!(r.findings.len(), 5);
        for f in &r.findings {
            assert_eq!(f.detected, f.value.is_some(), "{f:?}");
            assert!(!f.detected || f.status.is_ready());
        }
        assert_eq!((r.survival.len(), r.hesitation.len()), (5, 10));
        assert_eq!(r.question_value.len(), 10);
        for curve in &r.survival {
            for p in &curve.points {
                check_share(&p.still_in);
            }
            for w in curve.points.windows(2) {
                assert!(w[0].still_in.count >= w[1].still_in.count, "{curve:?}");
            }
        }
        for t in behaviour_tests(&r.hesitation, &r.second_thoughts, &r.pace) {
            check_share(&t.3.group);
            check_share(&t.3.reference);
            assert_eq!(t.3.verdict.is_some(), t.3.status.is_ready());
        }
        for q in &r.question_value {
            check_share(&q.left_here);
            assert_eq!(q.status.is_ready(), q.n >= q.min_n, "{q:?}");
            assert_eq!(q.rank.is_some(), q.bits_per_minute.is_some());
        }
        for c in &r.channels {
            assert_eq!(c.steps.len(), TOTAL_QUIZ_STEPS + 2);
            c.steps.iter().for_each(|s| check_share(&s.left));
        }
        for g in &r.gaps {
            check_share(&g.moved_on);
            assert_eq!(g.moved_on.count + g.stalled, g.moved_on.n);
            assert_eq!(g.buckets.iter().map(|b| b.count).sum::<usize>(), g.time.n);
        }
        let p = &r.paths;
        assert!(p.nodes.iter().all(|x| x.count >= MIN_PATH));
        assert!(p.links.iter().all(|x| x.count >= MIN_PATH));
        assert!(p.top_paths.iter().all(|x| x.count >= MIN_PATH));
        for node in p.nodes.iter().filter(|n| n.column > 0) {
            let into: usize = p
                .links
                .iter()
                .filter(|l| l.to == node.id)
                .map(|l| l.count)
                .sum();
            assert_eq!(into, node.count, "flow into {}", node.id);
        }
        let ids: HashSet<&str> = p.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids.len(), p.nodes.len(), "node ids are unique");

        let a = &r.arrivals;
        assert_eq!((a.hours.len(), a.days.len(), a.cells.len()), (24, 7, 168));
        for total in [
            a.hours.iter().map(|h| h.starts).sum::<usize>(),
            a.days.iter().map(|d| d.starts).sum(),
            a.cells.iter().map(|c| c.starts).sum(),
        ] {
            assert_eq!(total, b.people);
        }
    }

    const FULL: [usize; 7] = [0, 1, 0, 0, 0, 0, 0];

    /// `n` people who all finished and claimed ten days ago; `buys(i)` decides who bought.
    fn cohort(
        n: usize,
        answers: &dyn Fn(usize) -> Vec<usize>,
        buys: &dyn Fn(usize) -> bool,
    ) -> World {
        let mut w = World::default();
        for i in 0..n {
            let id = format!("a{i:04}");
            let start = NOW - 10 * DAY + i as i64 * MINUTE_MS;
            w.attempt(&id, &format!("v{i}"), "google", start, 4_000, &answers(i));
            w.offer(
                &id,
                "random_holdout",
                start + 40_000,
                buys(i).then_some(HOUR_MS),
            );
        }
        w
    }

    #[test]
    fn empty_database_is_pending_everywhere() {
        let r = World::default().report();
        assert_eq!(r.basis.attempts, 0);
        assert!(r.findings.iter().all(|f| !f.status.is_ready()));
        assert!(!r.landing.recorded && r.landing.started.rate.is_none());
        assert!(r.paths.nodes.is_empty() && r.channels.is_empty());
        assert!(r.arrivals.follows_clock.is_none());
    }

    #[test]
    fn single_visitor_is_counted_but_never_described() {
        let mut w = World::default();
        w.attempt("a", "v", "TikTok ", NOW - DAY, 3_000, &FULL);
        w.offer("a", "bandit", NOW - DAY + 30_000, None);
        let r = w.report();
        assert_eq!(
            (r.basis.people, r.basis.finished, r.basis.claimed),
            (1, 1, 1)
        );
        assert_eq!(r.basis.mature_offers, 0);
        assert!(r.paths.nodes.is_empty(), "one person is never a path");
        assert!(r.hesitation[0].everyone.median_ms.is_none());
        assert_eq!(r.channels.len(), 1);
        assert_eq!(
            r.channels[0].channel, "other",
            "a tiny channel is not named"
        );
        // The offer is a day old, so nobody has stalled yet.
        assert_eq!((r.gaps[1].moved_on.n, r.gaps[1].still_open), (0, 1));
    }

    #[test]
    fn someone_still_answering_has_not_left() {
        let mut w = World::default();
        w.attempt("a", "v", "google", NOW - MINUTE_MS, 1_000, &[0, 1]);
        let r = w.report();
        assert_eq!(r.basis.in_progress, 1);
        assert_eq!(r.survival[0].starts, 0);
        assert!(r.question_value.iter().all(|q| q.left_here.count == 0));

        let mut w = World::default();
        w.attempt("a", "v", "google", NOW - HOUR_MS, 1_000, &[0, 1]);
        let r = w.report();
        assert_eq!(r.basis.in_progress, 0);
        let q3 = &r.question_value[5];
        assert_eq!(q3.question.step_index, 2);
        assert_eq!((q3.left_here.count, q3.left_here.n), (1, 1));
    }

    #[test]
    fn active_result_reader_has_not_left_the_claim_step() {
        let mut w = World::default();
        w.attempt("a", "v", "direct", NOW - HOUR_MS, 1_000, &FULL);
        w.events.push(RecordEvent {
            event_id: "tap".into(),
            person_id: None,
            visit_id: Some("a".into()),
            offer_id: None,
            event_type: "result_heatmap_tapped".into(),
            occurred_at: NOW - MINUTE_MS,
            is_synthetic: false,
        });
        let r = w.report();
        assert_eq!((r.basis.finished, r.basis.in_progress), (1, 1));
        assert_eq!((r.gaps[0].still_open, r.gaps[0].stalled), (1, 0));
        assert_eq!(r.paths.n, 0);
        assert_eq!(r.channels[0].steps[8].left.n, 0);
    }

    #[test]
    fn all_one_branch_leaves_the_others_empty() {
        let r = cohort(60, &|_| FULL.to_vec(), &|i| i % 3 == 0).report();
        assert_eq!(r.survival[1].starts, 60);
        assert!(r.survival[2..].iter().all(|c| c.starts == 0));
        assert!(r.question_value[2..5].iter().all(|q| q.n == 0));
        // Everybody gave the same answer, so no question can be compared.
        assert!(r.question_value.iter().all(|q| !q.status.is_ready()));
        assert_eq!(r.paths.top_paths.len(), 2);
        assert_eq!(r.paths.top_paths[0].count, 40);
        assert_eq!(r.basis.bought_7d, 20);
    }

    #[test]
    fn ties_and_zero_latency_stay_finite() {
        let mut w = cohort(90, &|i| vec![i % 4, 0, 0, 0, 0, 0, i % 2], &|i| i % 2 == 0);
        for e in &mut w.exposures {
            e.latency_ms = Some(0);
            e.answered_at = Some(e.shown_at);
        }
        let r = w.report();
        assert_eq!(r.hesitation[0].everyone.median_ms, Some(0));
        // Nobody is slower than the median when all are equal.
        assert_eq!(r.hesitation[0].claim_slow_vs_fast.group.n, 0);
        // A question that takes no time has no per-minute value.
        assert!(r.question_value.iter().all(|q| q.bits_per_minute.is_none()));
        let q7 = &r.question_value[9];
        assert!(q7.signal_proven && q7.signal_bits.is_some_and(|b| b > 0.9));

        // Same clock time for everyone: all in one pace group, nothing to compare.
        let r = cohort(90, &|_| FULL.to_vec(), &|_| false).report();
        assert_eq!(r.pace.groups[0].people, 90);
        assert!(!r.pace.claim_slow_vs_fast.status.is_ready());
    }

    #[test]
    fn pace_cuts_keep_distinct_milliseconds_in_equal_thirds() {
        let mut w = cohort(60, &|_| FULL.to_vec(), &|_| true);
        for (i, e) in w
            .exposures
            .iter_mut()
            .filter(|e| e.step_index == LAST_STEP)
            .enumerate()
        {
            e.answered_at = Some(e.shown_at + i as i64);
        }
        let pace = w.report().pace;
        assert!(pace
            .groups
            .iter()
            .all(|g| g.people == 20 && g.bought.rate == Some(1.0)));
    }

    #[test]
    fn separate_holders_in_one_browser_and_prefiltered_repeats_count_once() {
        let mut w = World::default();
        for id in ["first", "second"] {
            w.attempt(id, "shared", "direct", NOW - 10 * DAY, 1_000, &FULL);
            w.offer(id, "bandit", NOW - 10 * DAY + 60_000, Some(1_000));
        }
        w.repeats = vec!["stitched".into(), "stitched".into(), "first".into()];
        let r = w.report();
        assert_eq!((r.basis.attempts, r.basis.extra_attempts_excluded), (3, 1));
        assert_eq!(
            (r.basis.people, r.basis.claimed, r.basis.bought_7d),
            (2, 2, 2)
        );
    }

    #[test]
    fn checkout_must_follow_claim_and_precede_payment_in_the_first_week() {
        let mut w = cohort(22, &|_| FULL.to_vec(), &|i| i == 0 || i == 2);
        // A pre-claim order cannot invalidate a later legitimate checkout.
        w.orders[1].ordered_at = w.offers[2].offered_at - 1;
        for (i, o) in w.offers.iter().enumerate() {
            w.checkouts.push(CheckoutStart {
                offer_id: o.offer_id.clone(),
                started_at: o.offered_at
                    + match i {
                        0 => HOUR_MS + 1,
                        1 => -1,
                        _ => SEVEN_DAYS_MS,
                    },
            });
        }
        let r = w.report();
        // The payment proves a checkout, but its logged timestamp cannot measure either gap.
        assert_eq!((r.gaps[1].moved_on.count, r.gaps[1].moved_on.n), (21, 22));
        assert_eq!((r.gaps[1].time.n, r.gaps[1].buckets[6].count), (20, 20));
        assert_eq!((r.gaps[2].moved_on.count, r.gaps[2].time.n), (1, 0));
    }

    #[test]
    fn negative_or_missing_durations_never_go_below_zero() {
        let mut w = cohort(25, &|_| FULL.to_vec(), &|_| true);
        for e in &mut w.exposures {
            e.latency_ms = None;
            e.answered_at = Some(e.shown_at - 5_000);
        }
        for o in &mut w.offers {
            o.offered_at -= DAY;
        }
        let r = w.report();
        assert_eq!(r.hesitation[0].everyone.median_ms, Some(0));
        assert_eq!(r.gaps[0].time.median_ms, Some(0));
    }

    #[test]
    fn chance_information_is_removed_exactly_once() {
        // Q7 answer 0 buys 30 of 40, answer 1 buys 10 of 40.
        let w = cohort(80, &|i| vec![0, 1, 0, 0, 0, 0, i % 2], &|i| {
            (i / 2) % 4 < if i % 2 == 0 { 3 } else { 1 }
        });
        let r = w.report();
        let q = &r.question_value[9];
        let measured = 1.0 - binary_entropy_bits(0.25);
        let noise = 1.0 / (160.0 * std::f64::consts::LN_2);
        assert_eq!(q.measured_bits, Some(tidy(measured)));
        assert_eq!(q.noise_bits, Some(tidy(noise)));
        assert_eq!(q.signal_bits, Some(tidy(measured - noise)));
        assert_eq!(q.bits_per_minute, Some(tidy((measured - noise) * 15.0)));
        assert!(q.signal_proven && q.rank == Some(1));
        assert_eq!(r.findings[2].subject_key.as_deref(), Some("q7_readiness"));

        let failed = compute_onboarding(&w.input());
        assert!(!failed.findings[2].detected);
        assert!(failed
            .question_value
            .iter()
            .all(|q| !q.signal_proven && q.advice.is_none()));
        assert_eq!(failed.basis.finished, 80);
    }

    #[test]
    fn question_value_ignores_prices_the_bandit_chose() {
        let mut w = cohort(80, &|i| vec![0, 1, 0, 0, 0, 0, i % 2], &|i| i % 2 == 0);
        for o in &mut w.offers {
            o.arm = "bandit".to_string();
        }
        assert!(w.report().question_value.iter().all(|q| q.n == 0));
    }

    #[test]
    fn gates_open_exactly_at_the_minimum() {
        let two_answers = |i: usize| vec![0, 1, 0, 0, 0, 0, i % 2];
        let r = cohort(39, &two_answers, &|i| i % 3 == 0).report();
        assert_eq!((r.question_value[9].n, r.question_value[9].min_n), (39, 40));
        let r = cohort(40, &two_answers, &|i| i % 3 == 0).report();
        assert!(r.question_value[9].status.is_ready());

        let r = cohort(19, &|_| FULL.to_vec(), &|_| false).report();
        assert!(r.gaps[0].moved_on.rate.is_none() && r.paths.nodes.is_empty());
        let r = cohort(20, &|_| FULL.to_vec(), &|_| false).report();
        assert_eq!(r.gaps[0].moved_on.rate, Some(1.0));
        assert_eq!(r.gaps[1].stalled, 20);
        assert_eq!(
            r.findings[1].subject_key.as_deref(),
            Some("claim_to_checkout")
        );
        assert!(!r.pace.status.is_ready());
        assert!(!r.arrivals.status.is_ready());
        let r = cohort(120, &|_| FULL.to_vec(), &|_| false).report();
        assert!(r.pace.status.is_ready());
        // Two hours of traffic clearly follow the clock.
        assert_eq!(r.arrivals.follows_clock, Some(true));
        assert!(r.arrivals.busiest_hour.is_some());
    }

    #[test]
    fn one_person_counts_once_and_retakes_are_left_out() {
        let mut w = World::default();
        w.attempt("first", "v", "google", NOW - 9 * DAY, 1_000, &[0]);
        w.attempt("claimed", "v", "google", NOW - 8 * DAY, 1_000, &FULL);
        w.offer("claimed", "bandit", NOW - 8 * DAY + 60_000, None);
        w.attempt("later", "v", "google", NOW - 2 * DAY, 1_000, &FULL);
        // Same person on another device: only the repeat list can tell.
        w.attempt("other-device", "v2", "google", NOW - DAY, 1_000, &FULL);
        assert_eq!(w.report().basis.people, 2);
        w.repeats = vec!["other-device".to_string(), "claimed".to_string()];
        let b = w.report().basis;
        assert_eq!((b.people, b.extra_attempts_excluded), (1, 3));
        assert_eq!((b.claimed, b.mature_offers), (1, 1));
    }

    #[test]
    fn second_thoughts_follow_the_branch_the_person_ended_on() {
        let mut w = cohort(30, &|_| vec![1, 2, 0, 0, 0, 0, 0], &|_| false);
        let change = |id: usize, key: &str, from: usize, to: usize| AnswerChange {
            attempt_id: format!("a{id:04}"),
            question_key: key.to_string(),
            from_answer: from,
            to_answer: to,
        };
        for id in 0..6 {
            w.changes.push(change(id, "q1_disruption", 0, 1));
        }
        w.changes.push(change(6, "q1_disruption", 0, 3));
        w.changes.push(change(6, "q1_disruption", 3, 1));
        // On a branch left behind, for an unknown attempt and for an unknown question.
        w.changes.push(change(0, "q2_heat_trap", 0, 1));
        w.changes.push(change(999, "q3_partner", 0, 1));
        w.changes.push(change(7, "nope", 0, 1));
        let s = w.report().second_thoughts;
        assert_eq!((s.people.count, s.people.n), (7, 30));
        assert_eq!(s.questions[0].changed.count, 7);
        let top = s.questions[0].top_switch.as_ref();
        assert_eq!(
            top.map(|t| t.count),
            Some(7),
            "0 to 3 to 1 is one switch, 0 to 1"
        );
        assert!(s.questions[1..].iter().all(|q| q.changed.count == 0));

        // Four people are too few to name a switch.
        w.changes.truncate(4);
        assert!(w.report().second_thoughts.questions[0].top_switch.is_none());
    }

    #[test]
    fn rare_paths_are_pooled_and_flow_is_kept() {
        // Sizes 1 to 9 across branches and answers.
        let mut w = World::default();
        let mut id = 0;
        for (kind, size) in (1..10).enumerate() {
            for _ in 0..size {
                let answers = [kind % 4, kind / 4, 0];
                let name = format!("p{id}");
                w.attempt(
                    &name,
                    &name,
                    "google",
                    NOW - DAY,
                    1_000,
                    &answers[..2 + kind % 2],
                );
                id += 1;
            }
        }
        let r = w.report();
        assert_eq!(r.paths.n, 45);
        let first: usize = r
            .paths
            .nodes
            .iter()
            .filter(|n| n.column == 1)
            .map(|n| n.count)
            .sum();
        assert_eq!(first, 45, "everyone is somewhere");
    }

    #[test]
    fn a_small_leftover_pool_swallows_the_next_smallest_path() {
        let paths = vec![(0x11111, 30), (0x21111, 7), (0xE0000, 2)];
        assert_eq!(pool_paths(paths), vec![(0x11111, 30), (POOL, 9)]);
        assert_eq!(pool_paths(vec![(0xE0000, 3)]), vec![(POOL, 3)]);
    }

    #[test]
    fn young_offers_do_not_inflate_buying() {
        let mut w = World::default();
        for i in 0..30 {
            let id = format!("a{i}");
            w.attempt(&id, &id, "google", NOW - DAY, 1_000, &FULL);
            w.offer(&id, "bandit", NOW - DAY + 60_000, (i < 10).then_some(1_000));
        }
        let r = w.report();
        let last: Vec<&str> = r
            .paths
            .nodes
            .iter()
            .filter(|n| n.column == 5)
            .map(|n| n.id.as_str())
            .collect();
        assert_eq!(last, ["offer_under_7_days"]);
        assert_eq!((r.gaps[2].moved_on.n, r.gaps[2].still_open), (0, 0));
        assert_eq!(r.basis.bought_7d, 0);
    }

    #[test]
    fn purchases_and_maturity_include_exactly_seven_days() {
        let mut w = cohort(60, &|_| FULL.to_vec(), &|_| true);
        for (i, (o, paid)) in w.offers.iter_mut().zip(&mut w.orders).enumerate() {
            o.offered_at = NOW - SEVEN_DAYS_MS
                + match i {
                    0..=17 => 0,
                    18..=19 => -1,
                    _ => 1,
                };
            paid.ordered_at = if i < 20 { NOW } else { o.offered_at + 1 };
            w.checkouts.push(CheckoutStart {
                offer_id: o.offer_id.clone(),
                started_at: o.offered_at,
            });
        }
        let r = w.report();
        assert_eq!((r.basis.mature_offers, r.basis.bought_7d), (20, 18));
        assert_eq!(r.gaps[2].moved_on.rate, Some(0.9));
        assert_eq!(r.gaps[2].buckets[6].count, 18);
        w.offers[0].offered_at += 1;
        let r = w.report();
        assert_eq!(r.basis.mature_offers, 19);
        assert!(r.gaps[1..].iter().all(|g| g.moved_on.rate.is_none()));
    }

    #[test]
    fn gap_times_fall_in_the_right_bucket() {
        let mut w = cohort(24, &|_| FULL.to_vec(), &|i| i < 4);
        for i in 0..8_usize {
            w.checkouts.push(CheckoutStart {
                offer_id: format!("offer-a{i:04}"),
                started_at: NOW - 10 * DAY + i as i64 * MINUTE_MS + 40_000 + MINUTE_MS,
            });
        }
        // Eight days later is outside the week.
        w.checkouts.push(CheckoutStart {
            offer_id: "offer-a0010".to_string(),
            started_at: NOW - DAY,
        });
        let r = w.report();
        assert_eq!((r.gaps[1].moved_on.count, r.gaps[1].stalled), (8, 16));
        assert_eq!(
            r.gaps[1].buckets[0].count, 8,
            "exactly one minute is up to one minute"
        );
        assert_eq!((r.gaps[2].moved_on.count, r.gaps[2].moved_on.n), (4, 8));
        assert_eq!(r.gaps[2].buckets[3].count, 4);
    }

    #[test]
    fn landing_rates_require_measured_views_and_only_settled_hours_can_lose_people() {
        let mut w = cohort(30, &|_| FULL.to_vec(), &|_| false);
        let r = w.report();
        assert!(!r.landing.recorded);
        assert_eq!(r.channels[0].steps[0].left.n, 0);

        // Counting began before the twentieth person started.
        w.landing = Some(LandingViews {
            recorded_since: NOW - 10 * DAY + 20 * MINUTE_MS,
            settled_before: NOW - 10 * DAY + 25 * MINUTE_MS,
            by_source: vec![
                LandingCount {
                    source: "google".to_string(),
                    views: 25,
                    settled_views: 20,
                },
                LandingCount {
                    source: "tiktok".to_string(),
                    views: 15,
                    settled_views: 0,
                },
            ],
        });
        let r = w.report();
        assert_eq!(r.landing.views, 40);
        assert_eq!((r.landing.started.count, r.landing.started.n), (10, 40));
        let lost = &r.channels[0].steps[0].left;
        assert_eq!((lost.count, lost.n), (15, 20));
        assert_eq!(r.channels.len(), 1, "recent views cannot be losses");

        w.landing = Some(LandingViews {
            recorded_since: 0,
            settled_before: NOW,
            by_source: Vec::new(),
        });
        let r = w.report();
        assert_eq!((r.landing.views, r.landing.started.n), (0, 0));
        assert_eq!(r.landing.started.rate, None);
        assert_eq!(r.channels[0].steps[0].left.rate, None);
        for (views, rate) in [(29, None), (30, Some(1.0)), (60, Some(0.5))] {
            w.landing.as_mut().unwrap().by_source = vec![LandingCount {
                source: "google".into(),
                views,
                settled_views: views,
            }];
            let r = w.report();
            assert_eq!(r.landing.views, views);
            assert_eq!(r.landing.started.rate, rate);
            assert_eq!(r.channels[0].steps[0].left.rate, rate.map(|x| 1.0 - x));
        }
    }

    #[test]
    fn live_funnel_only_reports_landing_conversion_for_comparable_views() {
        let mut w = cohort(30, &|_| FULL.to_vec(), &|_| false);
        for (views, since, expected) in [
            (29, 0, None),
            (60, 0, Some(50.0)),
            (60, NOW - 10 * DAY + MINUTE_MS, None),
        ] {
            w.landing = Some(LandingViews {
                recorded_since: since,
                settled_before: NOW,
                by_source: vec![LandingCount {
                    source: "google".into(),
                    views,
                    settled_views: views,
                }],
            });
            let landing = w.report().landing;
            let funnel = crate::analysis::compute_team_report_with_landing(
                "real",
                NOW,
                &w.visits,
                &w.exposures,
                &w.offers,
                &w.orders,
                &[],
                &[],
                Some(&landing),
            )
            .funnel_dropoff;
            assert_eq!(
                funnel.stages[0].count,
                if expected.is_some() { views } else { 30 }
            );
            assert_eq!(funnel.stages[1].step_conversion_pct, expected);
            if expected.is_none() {
                assert_ne!(
                    funnel.onboarding_summary.biggest_macro_leak_label,
                    "Landing -> Quiz Start"
                );
            }
        }
    }

    #[test]
    fn a_reopened_branch_needs_a_new_answer_to_finish() {
        let mut w = World::default();
        w.attempt("a", "v", "google", NOW - 2 * DAY, 4_000, &FULL);
        w.exposures[1].answered_at = None;
        w.exposures[1].answer_index = None;
        assert_eq!(w.report().basis.finished, 0);
        w.exposures[1].answered_at = Some(NOW - DAY);
        w.exposures[1].answer_index = Some(2);
        assert_eq!(w.report().basis.finished, 1);
    }

    #[test]
    fn a_leaky_channel_is_found_and_even_channels_are_not() {
        let mut w = World::default();
        for i in 0..200 {
            let id = format!("a{i:03}");
            let source = if i % 2 == 0 { "tiktok" } else { "google" };
            let leaves = i % 2 == 0 && i % 4 == 0;
            let answers = if leaves { &FULL[..2] } else { &FULL[..] };
            w.attempt(&id, &id, source, NOW - DAY, 1_000, answers);
        }
        let r = w.report();
        let leak = &r.findings[3];
        assert_eq!(leak.subject_key.as_deref(), Some("tiktok"));
        assert_eq!(leak.segment_key.as_deref(), Some("q3"));
        assert_eq!(leak.value, Some(50.0));
        assert!(leak.ci_low.is_some_and(|lo| lo > 30.0));
        assert_eq!(r.findings[0].subject_key.as_deref(), Some("q3_partner"));

        for v in &mut w.visits {
            v.utm_source = Some(if v.visit_id.ends_with(['0', '1', '2', '3', '4']) {
                "tiktok".to_string()
            } else {
                "google".to_string()
            });
        }
        let even = w.report();
        assert!(even.findings[3].status.is_ready() && !even.findings[3].detected);
    }

    #[test]
    fn a_tiny_extreme_group_never_wins_a_finding() {
        let mut w = World::default();
        // 100 on one branch: 10 leave at the last question. 19 on another: all leave at Q2.
        for i in 0..119 {
            let id = format!("a{i:03}");
            let (source, answers): (_, &[usize]) = match i {
                0..=9 => ("google", &FULL[..6]),
                10..=99 => ("google", &FULL),
                _ => ("tiktok", &[1]),
            };
            w.attempt(&id, &id, source, NOW - DAY, 1_000, answers);
        }
        let r = w.report();
        let tiny = r.question_value.iter().find(|q| q.left_here.count == 19);
        assert!(tiny.is_some_and(|q| q.left_here.rate.is_none()));
        let leak = &r.findings[0];
        assert!(leak.status.is_ready() && leak.detected);
        assert_eq!((leak.n, leak.value), (100, Some(0.1)));
        for f in &r.findings {
            assert_ne!(f.subject_key.as_deref(), Some("tiktok"));
            assert!(!f.detected || f.n >= MIN_GROUP, "{f:?}");
        }
    }

    #[test]
    fn slow_answers_that_go_with_buying_are_flagged() {
        let mut w = cohort(200, &|_| FULL.to_vec(), &|i| {
            i % 10 < if i % 2 == 0 { 8 } else { 2 }
        });
        for (i, e) in w.exposures.iter_mut().enumerate() {
            if e.step_index == 5 {
                e.latency_ms = Some(if (i / 7) % 2 == 0 { 9_000 } else { 3_000 });
            }
        }
        let r = w.report();
        let f = &r.findings[4];
        assert!(f.detected && f.exploratory);
        assert_eq!(f.subject_key.as_deref(), Some("q6_barrier"));
        assert_eq!(f.segment_key.as_deref(), Some("slow_answer_buy"));
        assert!(f.value.is_some_and(|v| v > 0.0));
    }

    #[test]
    fn marginal_behaviour_correlations_stay_in_the_table() {
        let mut r = cohort(200, &|_| FULL.to_vec(), &|_| false).report();
        let c = &mut r.pace.buy_slow_vs_fast;
        *c = compare((60, 100), (40, 100));
        adjust(vec![c]);
        assert_eq!(c.verdict, Some(Verdict::Higher));
        let findings = compute_findings(&r);
        assert!(findings[4].exploratory && !findings[4].detected);
    }

    #[test]
    fn pacific_clock_handles_daylight_saving() {
        // 2026-03-08 09:59 and 10:00 UTC: 1:59 AM then 3:00 AM, a Sunday.
        let march = days_from_civil(2026, 3, 8) * DAY + 10 * HOUR_MS;
        assert_eq!(pacific_day_hour(march - 1), (6, 1));
        assert_eq!(pacific_day_hour(march), (6, 3));
        // 2026-11-01 08:59 and 09:00 UTC: 1:59 AM then 1:00 AM again.
        let november = days_from_civil(2026, 11, 1) * DAY + 9 * HOUR_MS;
        assert_eq!(pacific_day_hour(november - 1), (6, 1));
        assert_eq!(pacific_day_hour(november), (6, 1));
        assert_eq!(pacific_day_hour(november + HOUR_MS), (6, 2));
        // The epoch was Wednesday 4 PM in Los Angeles; year ends must not slip.
        assert_eq!(pacific_day_hour(0), (2, 16));
        assert_eq!(pacific_day_hour(-1), (2, 15));
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
        assert_eq!(pacific_day_hour(days_from_civil(2027, 1, 1) * DAY), (3, 16));
    }

    #[test]
    fn small_statistics_match_known_values() {
        for (x, df) in [(3.841, 1), (5.991, 2), (7.815, 3)] {
            assert!((chi_square_tail_small(x, df) - 0.05).abs() < 1e-3);
        }
        assert!((chi_square_tail_large(35.172, 23) - 0.05).abs() < 1e-3);
        assert_eq!(percentile(&[], 50), None);
        assert_eq!(percentile(&[7], 90), Some(7));
        assert_eq!(percentile(&[0, 10], 25), Some(3));
        assert_eq!(
            percentile(&(0..24).map(|i| i * 5).collect::<Vec<_>>(), 90),
            Some(104)
        );
        for x in [f64::NAN, f64::INFINITY, -0.0] {
            assert!(tidy(x) == 0.0 && tidy(x).is_sign_positive());
        }
        // Newcombe (1998), 56/70 against 48/80: 0.0524 to 0.3339.
        let c = compare((56, 70), (48, 80));
        assert!(c.ci_low_pp.is_some_and(|x| (x - 5.24).abs() < 0.02));
        assert!(c.ci_high_pp.is_some_and(|x| (x - 33.39).abs() < 0.02));
    }

    fn simulated(extra: usize, reverse: bool) -> OnboardingReport {
        let mut d = generate_synthetic_dataset(NOW, extra, 7);
        let mut changes = simulate_answer_changes(&d.exposures);
        if reverse {
            d.visits.reverse();
            d.exposures.reverse();
            d.offers.reverse();
            d.orders.reverse();
            changes.reverse();
        }
        let r = compute_onboarding(&OnboardingInput {
            now_ms: NOW,
            visits: &d.visits,
            exposures: &d.exposures,
            offers: &d.offers,
            orders: &d.orders,
            events: &d.events,
            answer_changes: &changes,
            checkout_starts: &[],
            repeat_attempt_ids: &[],
            landing: LandingSource::Visits,
        });
        check_invariants(&r);
        r
    }

    #[test]
    fn report_does_not_depend_on_input_order_or_cohort_size() {
        for n in [0, 1, 2, 19, 20, 60, 250, 3_600] {
            let a = format!("{:?}", simulated(n, false));
            assert_eq!(a, format!("{:?}", simulated(n, true)), "n = {n}");
        }
    }

    #[test]
    fn simulated_cohort_finds_what_the_simulator_put_there() {
        let r = simulated(3_600, false);
        // Timing and answer changes carry no built-in link to buying, so nothing may be claimed.
        assert!(r.findings[4].status.is_ready() && !r.findings[4].detected);
        let proven: Vec<&str> = r
            .question_value
            .iter()
            .filter(|q| q.signal_proven)
            .map(|q| q.question.question_key.as_str())
            .collect();
        assert!(proven.contains(&"q7_readiness"), "{proven:?}");
    }

    #[test]
    fn question_value_populates_voi_only_for_ready_rows() {
        let r = cohort(80, &|i| vec![0, 1, 0, 0, 0, 0, i % 2], &|i| {
            (i / 2) % 4 < if i % 2 == 0 { 3 } else { 1 }
        })
        .report();
        for q in &r.question_value {
            if q.status.is_ready() {
                assert!(q
                    .voi_cents_per_min
                    .is_some_and(|v| v.is_finite() && v >= 0.0));
                assert!(q
                    .drop_adjusted_signal
                    .is_some_and(|s| s.is_finite() && s >= 0.0));
            } else {
                assert_eq!(q.voi_cents_per_min, None);
                assert_eq!(q.drop_adjusted_signal, None);
            }
        }
        let q7 = &r.question_value[9];
        assert!(q7.status.is_ready());
        assert!(q7.voi_cents_per_min.is_some_and(|v| v > 0.0));
        assert!(q7.drop_adjusted_signal.is_some_and(|s| s > 0.0));
    }

    #[test]
    fn duplicate_visits_and_exposures_remain_order_independent() {
        let mut w = World::default();
        // Visitor v0 has two visit rows under different channels; earliest must win.
        // Attempt a0 has duplicate step 0 and step 1 rows (one unanswered, one answered); answered must win.
        for i in 0..24_usize {
            let aid = format!("a{i:02}");
            let vid = format!("v{i:02}");
            let start = NOW - 10 * DAY + (i as i64) * MINUTE_MS;
            w.attempt(&aid, &vid, "google", start, 2_000, &FULL);
            w.offer(&aid, "random_holdout", start + 30_000, Some(HOUR_MS));
        }
        // Second later visit for v00 from tiktok
        w.visits.push(RecordVisit {
            visit_id: "v00-later".to_string(),
            visitor_id: "v00".to_string(),
            started_at: NOW - 5 * DAY,
            utm_source: Some("tiktok".to_string()),
            utm_medium: None,
            utm_campaign: None,
            utm_content: None,
            ad_id: None,
            referrer: None,
            is_synthetic: false,
        });
        // Unanswered duplicate Q1 exposure for a00 with earlier shown_at (should keep answered Q1, min started_at)
        w.exposures.push(RecordExposure {
            attempt_id: "a00".to_string(),
            visit_id: "a00".to_string(),
            visitor_id: "v00".to_string(),
            step_index: 0,
            question_key: "q1_disruption".to_string(),
            branch_key: "core".to_string(),
            shown_at: NOW - 10 * DAY - 500,
            answered_at: None,
            answer_index: None,
            latency_ms: None,
            is_synthetic: false,
        });

        let run = |rev: bool| {
            let mut visits = w.visits.clone();
            let mut exposures = w.exposures.clone();
            let mut offers = w.offers.clone();
            let mut orders = w.orders.clone();
            if rev {
                visits.reverse();
                exposures.reverse();
                offers.reverse();
                orders.reverse();
            }
            let r = onboarding_report(
                &OnboardingInput {
                    now_ms: NOW,
                    visits: &visits,
                    exposures: &exposures,
                    offers: &offers,
                    orders: &orders,
                    events: &[],
                    answer_changes: &[],
                    checkout_starts: &[],
                    repeat_attempt_ids: &[],
                    landing: LandingSource::Visits,
                },
                false,
            );
            check_invariants(&r);
            r
        };

        let fwd = run(false);
        let rev = run(true);
        assert_eq!(format!("{fwd:?}"), format!("{rev:?}"));
        assert_eq!(fwd.channels[0].channel, "google");
    }

    #[test]
    fn stall_finding_prefers_larger_n_on_equal_rate_and_q7_never_advises_move_later() {
        // Build 100 people who finish Q1..Q7:
        // - 50 claim (50% stall at quiz_to_claim, n=100)
        // - Of the 50 who claim, 25 reach checkout (50% stall at claim_to_checkout, n=50)
        // - Of the 25 who reach checkout, 20 buy (20% stall at checkout_to_paid, n=25)
        // Equal 50% stall rate: quiz_to_claim (n=100) must beat claim_to_checkout (n=50).
        let mut w = World::default();
        for i in 0..100_usize {
            let id = format!("a{i:03}");
            let start = NOW - 10 * DAY + (i as i64) * MINUTE_MS;
            let q7_ans = i % 2;
            w.attempt(
                &id,
                &format!("v{i:03}"),
                "google",
                start,
                2_000,
                &[0, 0, 0, 0, 0, 0, q7_ans],
            );
            if i < 50 {
                let bought = (i < 20).then_some(HOUR_MS);
                w.offer(&id, "random_holdout", start + 30_000, bought);
                if i < 25 {
                    w.checkouts.push(CheckoutStart {
                        offer_id: format!("offer-{id}"),
                        started_at: start + 40_000,
                    });
                }
            }
        }
        let r = w.report();
        let stall = &r.findings[1];
        assert!(stall.detected);
        assert_eq!(stall.subject_key.as_deref(), Some("quiz_to_claim"));
        assert_eq!(stall.n, 100);

        // Also ensure Q7 (final step) is never given MoveLater even when unproven and leaky.
        let mut leaky_q7 = World::default();
        for i in 0..100_usize {
            let id = format!("b{i:03}");
            let start = NOW - 10 * DAY + (i as i64) * MINUTE_MS;
            let answers = if i < 40 {
                vec![0, 0, 0, 0, 0, 0] // shown Q7, left at Q7
            } else {
                vec![0, 0, 0, 0, 0, 0, i % 2]
            };
            leaky_q7.attempt(&id, &format!("u{i:03}"), "google", start, 2_000, &answers);
            if i >= 40 {
                leaky_q7.offer(&id, "random_holdout", start + 30_000, None);
            }
        }
        let r_leaky = leaky_q7.report();
        let q7 = &r_leaky.question_value[9];
        assert_eq!(q7.question.step_index, LAST_STEP);
        assert_ne!(q7.advice, Some(QuestionAdvice::MoveLater));
    }

    #[test]
    fn extreme_timestamps_in_pacific_day_hour_do_not_overflow() {
        for ts in [i64::MIN, i64::MIN + 1, -1, 0, i64::MAX - 1, i64::MAX] {
            let (day, hour) = pacific_day_hour(ts);
            assert!(day < 7, "day out of range for {ts}: {day}");
            assert!(hour < 24, "hour out of range for {ts}: {hour}");
        }
    }

    #[test]
    fn checkout_started_events_fallback_matches_explicit_checkout_starts() {
        let ds = generate_synthetic_dataset(NOW, 120, 42);
        let checkout_starts: Vec<CheckoutStart> = ds
            .events
            .iter()
            .filter(|e| e.event_type == "checkout_started")
            .filter_map(|e| {
                Some(CheckoutStart {
                    offer_id: e.offer_id.clone()?,
                    started_at: e.occurred_at,
                })
            })
            .collect();
        let explicit = compute_onboarding(&OnboardingInput {
            now_ms: NOW,
            visits: &ds.visits,
            exposures: &ds.exposures,
            offers: &ds.offers,
            orders: &ds.orders,
            events: &ds.events,
            answer_changes: &[],
            checkout_starts: &checkout_starts,
            repeat_attempt_ids: &[],
            landing: LandingSource::Visits,
        });
        let from_events = compute_onboarding(&OnboardingInput {
            now_ms: NOW,
            visits: &ds.visits,
            exposures: &ds.exposures,
            offers: &ds.offers,
            orders: &ds.orders,
            events: &ds.events,
            answer_changes: &[],
            checkout_starts: &[],
            repeat_attempt_ids: &[],
            landing: LandingSource::Visits,
        });
        assert_eq!(format!("{explicit:?}"), format!("{from_events:?}"));

        let all_large = vec![(0x11111, MIN_PATH), (0x21111, MIN_PATH + 3)];
        assert_eq!(pool_paths(all_large.clone()), all_large);
    }
}
