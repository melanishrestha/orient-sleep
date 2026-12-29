use crate::{sample_beta, SEED_PROPENSITY_SALT};
use orion_core::{
    is_valid_discount_tier, BANDIT_EXPLORE_FLOOR, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS,
    RANDOM_HOLDOUT_PROB, TEST_PRICE_CENTS,
};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Default weak Beta prior pseudocount parameters (fallback for non-standard tiers).
pub const PRIOR_ALPHA: f64 = 1.0;
pub const PRIOR_BETA: f64 = 7.0;

/// Profit-neutral weak Beta prior (`alpha + beta = 8.0`) per discount tier.
/// Each tier starts at identical prior expected net contribution (`110¢`):
/// - `$3` off ($11 margin): Beta(0.8, 7.2) -> 10.0% * 1100¢ = 110¢
/// - `$6` off ($8 margin):  Beta(1.1, 6.9) -> 13.75% * 800¢ = 110¢
/// - `$10` off ($4 margin): Beta(2.2, 5.8) -> 27.5% * 400¢ = 110¢
///
/// This avoids starving the `$10` arm during early Thompson Sampling while remaining
/// weak enough (n = 8) to converge quickly from real observations.
pub fn prior_for_discount(discount_cents: i64) -> (f64, f64) {
    match discount_cents {
        300 => (0.8, 7.2),
        600 => (1.1, 6.9),
        1000 => (2.2, 5.8),
        _ => (PRIOR_ALPHA, PRIOR_BETA),
    }
}

/// Commercial & purchase-intent segment used by the pricing bandit.
///
/// ETHICAL PRICING INVARIANT:
/// Derived STRICTLY from commercial/intent questions (`q6_barrier`, `q7_readiness`,
/// `q5_tried`, `q3_partner`) and NEVER from clinical sleep disruption symptoms
/// (`q1_disruption`, `q2_*`, `q4_frequency`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SegmentKey {
    HighIntentLowFriction,
    PriceSensitiveReady,
    ModerateIntentInvested,
    SkepticalComparing,
    CuriousBrowser,
}

impl SegmentKey {
    pub const ALL: [SegmentKey; 5] = [
        SegmentKey::HighIntentLowFriction,
        SegmentKey::PriceSensitiveReady,
        SegmentKey::ModerateIntentInvested,
        SegmentKey::SkepticalComparing,
        SegmentKey::CuriousBrowser,
    ];

    pub fn all() -> &'static [SegmentKey] {
        &Self::ALL
    }

    /// Derive commercial segment strictly from:
    /// - step 2: `q3_partner`
    /// - step 4: `q5_tried`
    /// - step 5: `q6_barrier`
    /// - step 6: `q7_readiness`
    ///
    /// Clinical/symptom steps (0, 1, 3) are intentionally ignored.
    pub fn from_answers(answers: &BTreeMap<usize, usize>) -> Self {
        let q3_partner = *answers.get(&2).unwrap_or(&0);
        let q5_tried = *answers.get(&4).unwrap_or(&3);
        let q6_barrier = *answers.get(&5).unwrap_or(&1);
        let q7_readiness = *answers.get(&6).unwrap_or(&2);

        // 1. Low-intent browsers ("Just curious", or passive comparers who have tried nothing and have non-price friction)
        if q7_readiness == 3
            || (q7_readiness == 2 && q5_tried == 3 && q6_barrier != 3 && q6_barrier != 0)
        {
            return SegmentKey::CuriousBrowser;
        }

        // 2. Price-paused shoppers who are actively considering ("Ready this week", "This month", or "Comparing options")
        if q6_barrier == 0 && q7_readiness <= 2 {
            return SegmentKey::PriceSensitiveReady;
        }

        // 3. High-intent, low price-friction buyers ("Sure Things")
        let commercially_invested = q5_tried == 1 || q5_tried == 2 || q3_partner == 1;
        if (q7_readiness == 0 && q6_barrier != 0)
            || (q7_readiness == 1 && q6_barrier == 3 && commercially_invested)
        {
            return SegmentKey::HighIntentLowFriction;
        }

        // 4. Moderate-intent shoppers with prior sleep spend or couple thermostat friction
        if q7_readiness <= 2 && commercially_invested {
            return SegmentKey::ModerateIntentInvested;
        }

        // 5. Cautious evaluators comparing options or working through proof/comfort barriers
        SegmentKey::SkepticalComparing
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            SegmentKey::HighIntentLowFriction => "high_intent_low_friction",
            SegmentKey::PriceSensitiveReady => "price_sensitive_ready",
            SegmentKey::ModerateIntentInvested => "moderate_intent_invested",
            SegmentKey::SkepticalComparing => "skeptical_comparing",
            SegmentKey::CuriousBrowser => "curious_browser",
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            SegmentKey::HighIntentLowFriction => "High-Intent, Low Friction",
            SegmentKey::PriceSensitiveReady => "Price-Paused Ready Buyers",
            SegmentKey::ModerateIntentInvested => "Invested Mid-Intent Shoppers",
            SegmentKey::SkepticalComparing => "Cautious Evaluators",
            SegmentKey::CuriousBrowser => "Low-Intent Browsers",
        }
    }

    pub fn archetype(&self) -> &'static str {
        match self {
            SegmentKey::HighIntentLowFriction => "Sure Things",
            SegmentKey::PriceSensitiveReady => "High-Elasticity Persuadables",
            SegmentKey::ModerateIntentInvested => "Mid-Tier Persuadables",
            SegmentKey::SkepticalComparing => "Value-Driven Evaluators",
            SegmentKey::CuriousBrowser => "Lost Causes",
        }
    }

    pub fn description(&self) -> &'static str {
        match self {
            SegmentKey::HighIntentLowFriction => {
                "\"This week\" or no-barrier invested buyers; convert strongly at $3 off without margin giveaways."
            }
            SegmentKey::PriceSensitiveReady => {
                "Active purchase timeline with $25 price/ROI hesitation; steep lift from $10 off."
            }
            SegmentKey::ModerateIntentInvested => {
                "Wearable owners, mattress spenders, or opposite-temp couples evaluating this month; sweet spot at $6 off."
            }
            SegmentKey::SkepticalComparing => {
                "Comparing options with proof or patch-comfort hesitation; moderate nudge from $6 off."
            }
            SegmentKey::CuriousBrowser => {
                "Researching or passive browsers; low conversion at every price tier—preserve margin with $3 off."
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BetaArm {
    pub discount_cents: i64,
    pub alpha: f64,
    pub beta: f64,
}

impl BetaArm {
    pub fn new_prior(discount_cents: i64) -> Self {
        let (alpha, beta) = prior_for_discount(discount_cents);
        Self {
            discount_cents,
            alpha,
            beta,
        }
    }

    /// Returns `true` iff this discount arm satisfies oneshot margin protection
    /// (`final_price_cents >= 1500` and `net_margin_cents >= 400`).
    pub fn is_eligible(&self) -> bool {
        is_valid_discount_tier(self.discount_cents)
    }

    pub fn mean(&self) -> f64 {
        if !self.alpha.is_finite()
            || !self.beta.is_finite()
            || self.alpha <= 0.0
            || self.beta <= 0.0
        {
            return 0.0;
        }
        let denom = self.alpha + self.beta;
        if denom <= 0.0 || !denom.is_finite() {
            0.0
        } else {
            (self.alpha / denom).clamp(0.0, 1.0)
        }
    }

    /// Exact signed unit margin in cents (`list - COGS - discount`).
    pub fn margin_cents(&self) -> f64 {
        (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - self.discount_cents) as f64
    }

    pub fn expected_net_contribution_cents(&self) -> f64 {
        self.mean() * self.margin_cents()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfferObservation {
    pub segment: SegmentKey,
    pub discount_cents: i64,
    pub converted_7d: bool,
}

impl OfferObservation {
    pub fn from_answers(
        answers: &BTreeMap<usize, usize>,
        discount_cents: i64,
        converted_7d: bool,
    ) -> Self {
        Self {
            segment: SegmentKey::from_answers(answers),
            discount_cents,
            converted_7d,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BanditPolicy {
    pub policy_version: String,
    pub prior_alpha: f64,
    pub prior_beta: f64,
    pub arms: BTreeMap<SegmentKey, Vec<BetaArm>>,
    #[serde(skip)]
    win_probs_cache: BTreeMap<SegmentKey, BTreeMap<i64, f64>>,
}

impl BanditPolicy {
    pub fn default_prior(policy_version: &str) -> Self {
        let mut arms = BTreeMap::new();
        for &seg in SegmentKey::all() {
            let tier_arms = DISCOUNT_TIERS_CENTS
                .iter()
                .map(|&d| BetaArm::new_prior(d))
                .collect();
            arms.insert(seg, tier_arms);
        }
        let mut policy = Self {
            policy_version: policy_version.to_string(),
            prior_alpha: PRIOR_ALPHA,
            prior_beta: PRIOR_BETA,
            arms,
            win_probs_cache: BTreeMap::new(),
        };
        policy.rebuild_win_probs_cache();
        policy
    }

    pub fn rebuild_win_probs_cache(&mut self) {
        let mut cache = BTreeMap::new();
        for (&seg, seg_arms) in &self.arms {
            cache.insert(seg, thompson_win_probabilities(seg_arms));
        }
        self.win_probs_cache = cache;
    }

    pub fn cached_win_probs(&self, segment: SegmentKey) -> Option<&BTreeMap<i64, f64>> {
        self.win_probs_cache.get(&segment)
    }

    pub fn arms_for(&self, segment: SegmentKey) -> &[BetaArm] {
        self.arms.get(&segment).map(Vec::as_slice).unwrap_or(&[])
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssignmentDecision {
    pub arm: String,
    pub discount_cents: i64,
    pub propensity_score: f64,
    pub is_exploration: bool,
    pub policy_version: String,
    pub segment: SegmentKey,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicySegmentAllocation {
    pub segment: SegmentKey,
    pub segment_label: String,
    pub winning_discount_cents: i64,
    pub expected_profit_cents: f64,
    pub expected_conversion_rate: f64,
    pub arm_win_probabilities: BTreeMap<i64, f64>,
    pub arm_expected_profits_cents: BTreeMap<i64, f64>,
    pub total_observations: usize,
}

/// Deterministic Monte Carlo estimate of Thompson-Sampling win probabilities
/// across eligible `arms` (`is_valid_discount_tier`), optimizing
/// `theta_d * (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - d)`.
pub fn thompson_win_probabilities(arms: &[BetaArm]) -> BTreeMap<i64, f64> {
    let mut probs = BTreeMap::new();
    let eligible: Vec<&BetaArm> = arms.iter().filter(|a| a.is_eligible()).collect();
    if eligible.is_empty() {
        for &d in &DISCOUNT_TIERS_CENTS {
            probs.insert(d, 1.0 / (DISCOUNT_TIERS_CENTS.len() as f64));
        }
        return probs;
    }

    // Derive deterministic local seed from arm parameters so propensity estimation
    // is reproducible and never perturbs the caller's RNG stream.
    let mut seed = SEED_PROPENSITY_SALT;
    for arm in &eligible {
        seed ^= (arm.discount_cents as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        seed ^= arm.alpha.to_bits().rotate_left(13);
        seed ^= arm.beta.to_bits().rotate_right(7);
    }
    let mut mc_rng = StdRng::seed_from_u64(seed);
    let n_draws = 400_usize;
    let mut wins = vec![0_usize; eligible.len()];

    for _ in 0..n_draws {
        let mut best_idx = 0;
        let mut best_ev = f64::NEG_INFINITY;
        for (i, arm) in eligible.iter().enumerate() {
            let theta = sample_beta(&mut mc_rng, arm.alpha, arm.beta);
            let ev = theta * arm.margin_cents();
            if ev > best_ev {
                best_ev = ev;
                best_idx = i;
            }
        }
        wins[best_idx] += 1;
    }

    for arm in arms {
        if !arm.is_eligible() {
            probs.insert(arm.discount_cents, 0.0);
        }
    }
    for (i, arm) in eligible.iter().enumerate() {
        probs.insert(arm.discount_cents, wins[i] as f64 / n_draws as f64);
    }
    probs
}

/// Contextual stochastic discount assignment:
/// - 30% pure uniform random holdout (`random_holdout`, exact propensity `1/3`)
/// - 70% contextual profit-optimizing Thompson-Sampling bandit (`bandit`) with 10% internal
///   uniform exploration floor, optimizing `theta_d * (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - d)`.
pub fn assign_discount_for_context<R: Rng>(
    rng: &mut R,
    policy: &BanditPolicy,
    answers: &BTreeMap<usize, usize>,
) -> AssignmentDecision {
    let segment = SegmentKey::from_answers(answers);
    let segment_posteriors = policy.arms_for(segment);
    assign_discount_with_segment(
        rng,
        segment_posteriors,
        policy.cached_win_probs(segment),
        &policy.policy_version,
        segment,
    )
}

/// Lower-level stochastic policy given explicit segment posteriors (preserves Phase 1 API).
pub fn assign_discount<R: Rng>(
    rng: &mut R,
    segment_posteriors: &[BetaArm],
    policy_version: &str,
) -> AssignmentDecision {
    assign_discount_with_segment(
        rng,
        segment_posteriors,
        None,
        policy_version,
        SegmentKey::SkepticalComparing,
    )
}

fn assign_discount_with_segment<R: Rng>(
    rng: &mut R,
    segment_posteriors: &[BetaArm],
    cached_win_probs: Option<&BTreeMap<i64, f64>>,
    policy_version: &str,
    segment: SegmentKey,
) -> AssignmentDecision {
    let n_tiers = DISCOUNT_TIERS_CENTS.len() as f64;
    let uniform_prob = 1.0 / n_tiers;

    // Oneshot protection: underwater discount arms are never eligible for holdout or bandit selection.
    let eligible: Vec<&BetaArm> = segment_posteriors
        .iter()
        .filter(|a| a.is_eligible())
        .collect();

    // 30% pure uniform random holdout for unbiased causal inference & intent leaderboard
    if rng.gen::<f64>() < RANDOM_HOLDOUT_PROB {
        let idx = rng.gen_range(0..DISCOUNT_TIERS_CENTS.len());
        return AssignmentDecision {
            arm: "random_holdout".to_string(),
            discount_cents: DISCOUNT_TIERS_CENTS[idx],
            propensity_score: uniform_prob,
            is_exploration: true,
            policy_version: policy_version.to_string(),
            segment,
        };
    }

    let computed_probs;
    let win_probs: &BTreeMap<i64, f64> = match cached_win_probs {
        Some(c) => c,
        None => {
            computed_probs = thompson_win_probabilities(segment_posteriors);
            &computed_probs
        }
    };

    // 10% internal uniform exploration floor (pity timer) inside the bandit arm so no tier starves
    if rng.gen::<f64>() < BANDIT_EXPLORE_FLOOR || eligible.is_empty() {
        let (discount, propensity) = if eligible.is_empty() {
            let idx = rng.gen_range(0..DISCOUNT_TIERS_CENTS.len());
            (DISCOUNT_TIERS_CENTS[idx], uniform_prob)
        } else {
            let idx = rng.gen_range(0..eligible.len());
            let d = eligible[idx].discount_cents;
            let eligible_uniform = 1.0 / (eligible.len() as f64);
            let ts_p = *win_probs.get(&d).unwrap_or(&0.0);
            let p = BANDIT_EXPLORE_FLOOR * eligible_uniform + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p;
            (d, p.clamp(BANDIT_EXPLORE_FLOOR * eligible_uniform, 1.0))
        };
        return AssignmentDecision {
            arm: "bandit".to_string(),
            discount_cents: discount,
            propensity_score: propensity,
            is_exploration: true,
            policy_version: policy_version.to_string(),
            segment,
        };
    }

    // Thompson-Sample expected net contribution over eligible arms only.
    let mut best_discount = eligible[0].discount_cents;
    let mut best_ev = f64::NEG_INFINITY;
    for arm in &eligible {
        let theta = sample_beta(rng, arm.alpha, arm.beta);
        let ev = theta * arm.margin_cents();
        if ev > best_ev {
            best_ev = ev;
            best_discount = arm.discount_cents;
        }
    }

    let eligible_uniform = 1.0 / (eligible.len() as f64);
    let ts_p = *win_probs.get(&best_discount).unwrap_or(&0.0);
    let propensity = BANDIT_EXPLORE_FLOOR * eligible_uniform + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p;

    AssignmentDecision {
        arm: "bandit".to_string(),
        discount_cents: best_discount,
        propensity_score: propensity.clamp(BANDIT_EXPLORE_FLOOR * eligible_uniform, 1.0),
        is_exploration: false,
        policy_version: policy_version.to_string(),
        segment,
    }
}

/// Refit Beta posteriors across all `(SegmentKey, discount_cents)` arms from mature 7-day observations:
/// `alpha = prior_alpha + conversions`, `beta = prior_beta + non_conversions`.
pub fn refit_from_observations(obs: &[OfferObservation], next_version: &str) -> BanditPolicy {
    let mut policy = BanditPolicy::default_prior(next_version);
    for o in obs {
        if let Some(arms) = policy.arms.get_mut(&o.segment) {
            if let Some(arm) = arms
                .iter_mut()
                .find(|a| a.discount_cents == o.discount_cents && a.is_eligible())
            {
                if o.converted_7d {
                    arm.alpha += 1.0;
                } else {
                    arm.beta += 1.0;
                }
            }
        }
    }
    policy.rebuild_win_probs_cache();
    policy
}

/// Compute expected profit, conversion rate, and winning discount allocation per commercial segment.
pub fn policy_allocation_summary(policy: &BanditPolicy) -> Vec<PolicySegmentAllocation> {
    let mut out = Vec::with_capacity(SegmentKey::all().len());
    for &seg in SegmentKey::all() {
        let arms = policy.arms_for(seg);
        let raw_win_probs = thompson_win_probabilities(arms);
        let n_tiers = DISCOUNT_TIERS_CENTS.len() as f64;
        let uniform = 1.0 / n_tiers;

        // Incorporate the 10% internal explore floor into effective bandit allocation shares
        let mut arm_win_probabilities = BTreeMap::new();
        let mut arm_expected_profits_cents = BTreeMap::new();
        let mut winning_discount_cents = DISCOUNT_TIERS_CENTS[0];
        let mut best_ev = f64::NEG_INFINITY;
        let mut winning_conv = 0.0;
        let mut total_obs = 0_usize;

        for arm in arms {
            if !arm.is_eligible() {
                continue;
            }
            let ev = arm.expected_net_contribution_cents();
            arm_expected_profits_cents.insert(arm.discount_cents, ev);
            let ts_p = *raw_win_probs.get(&arm.discount_cents).unwrap_or(&uniform);
            let eff_share = BANDIT_EXPLORE_FLOOR * uniform + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p;
            arm_win_probabilities.insert(arm.discount_cents, eff_share);

            let (pa, pb) = prior_for_discount(arm.discount_cents);
            let obs_n = ((arm.alpha - pa) + (arm.beta - pb)).max(0.0).round() as usize;
            total_obs += obs_n;

            if ev > best_ev {
                best_ev = ev;
                winning_discount_cents = arm.discount_cents;
                winning_conv = arm.mean();
            }
        }

        out.push(PolicySegmentAllocation {
            segment: seg,
            segment_label: seg.display_name().to_string(),
            winning_discount_cents,
            expected_profit_cents: if best_ev.is_finite() { best_ev } else { 0.0 },
            expected_conversion_rate: winning_conv,
            arm_win_probabilities,
            arm_expected_profits_cents,
            total_observations: total_obs,
        });
    }
    out
}
