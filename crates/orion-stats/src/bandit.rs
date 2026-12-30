use crate::sample_beta;
use causal_engine::exact_beta_win_probs;
use orion_core::{
    is_valid_discount_tier, BANDIT_EXPLORE_FLOOR, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS,
    RANDOM_HOLDOUT_PROB, TEST_PRICE_CENTS,
};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Default weak Beta prior pseudocount parameters (fallback for non-standard tiers).
pub const PRIOR_ALPHA: f64 = 1.0;
pub const PRIOR_BETA: f64 = 7.0;

const STACK_TIER_CAP: usize = DISCOUNT_TIERS_CENTS.len();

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

    /// Exact signed unit margin in cents (`list - COGS - discount`), saturating on `i64` overflow.
    pub fn margin_cents(&self) -> f64 {
        TEST_PRICE_CENTS
            .saturating_sub(ESTIMATED_COGS_CENTS)
            .saturating_sub(self.discount_cents) as f64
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
    fn default_prior_uncached(policy_version: &str) -> Self {
        let mut arms = BTreeMap::new();
        for &seg in SegmentKey::all() {
            let tier_arms = DISCOUNT_TIERS_CENTS
                .iter()
                .map(|&d| BetaArm::new_prior(d))
                .collect();
            arms.insert(seg, tier_arms);
        }
        Self {
            policy_version: policy_version.to_string(),
            prior_alpha: PRIOR_ALPHA,
            prior_beta: PRIOR_BETA,
            arms,
            win_probs_cache: BTreeMap::new(),
        }
    }

    pub fn default_prior(policy_version: &str) -> Self {
        let mut policy = Self::default_prior_uncached(policy_version);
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

/// Exact analytical Thompson-Sampling win probabilities across eligible `arms`
/// (`is_valid_discount_tier`), optimizing `theta_d * (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - d)`
/// via `causal_engine::exact_beta_win_probs` (deterministic, zero RNG).
pub fn thompson_win_probabilities(arms: &[BetaArm]) -> BTreeMap<i64, f64> {
    let mut probs = BTreeMap::new();
    let mut stack_discounts = [0_i64; STACK_TIER_CAP];
    let mut stack_specs = [(0.0_f64, 0.0_f64, 0.0_f64); STACK_TIER_CAP];
    let mut eligible_len = 0_usize;
    let mut overflow_discounts: Vec<i64> = Vec::new();
    let mut overflow_specs: Vec<(f64, f64, f64)> = Vec::new();

    for arm in arms {
        if !arm.is_eligible() {
            probs.insert(arm.discount_cents, 0.0);
            continue;
        }
        let spec = (arm.alpha, arm.beta, arm.margin_cents() / 100.0);
        if eligible_len < STACK_TIER_CAP && overflow_specs.is_empty() {
            stack_discounts[eligible_len] = arm.discount_cents;
            stack_specs[eligible_len] = spec;
            eligible_len += 1;
        } else {
            if overflow_specs.is_empty() {
                overflow_discounts.extend_from_slice(&stack_discounts[..eligible_len]);
                overflow_specs.extend_from_slice(&stack_specs[..eligible_len]);
            }
            overflow_discounts.push(arm.discount_cents);
            overflow_specs.push(spec);
            eligible_len += 1;
        }
    }

    if eligible_len == 0 {
        probs.clear();
        let uniform = 1.0 / (DISCOUNT_TIERS_CENTS.len() as f64);
        for &d in &DISCOUNT_TIERS_CENTS {
            probs.insert(d, uniform);
        }
        return probs;
    }

    let (discounts, specs): (&[i64], &[(f64, f64, f64)]) = if overflow_specs.is_empty() {
        (
            &stack_discounts[..eligible_len],
            &stack_specs[..eligible_len],
        )
    } else {
        (&overflow_discounts, &overflow_specs)
    };
    let raw_probs = exact_beta_win_probs(specs);

    let mut eligible_sum = 0.0_f64;
    for (&discount_cents, raw_p) in discounts.iter().zip(raw_probs) {
        let p = if raw_p.is_finite() && raw_p >= 0.0 {
            raw_p
        } else {
            0.0
        };
        *probs.entry(discount_cents).or_insert(0.0) += p;
        eligible_sum += p;
    }
    if eligible_sum > 0.0 && eligible_sum.is_finite() {
        if (eligible_sum - 1.0).abs() > 1e-12 {
            for prob in probs.values_mut() {
                *prob /= eligible_sum;
            }
        }
    } else {
        let uniform = 1.0 / (discounts.len() as f64);
        for &discount_cents in discounts {
            *probs.entry(discount_cents).or_insert(0.0) += uniform;
        }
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
    // Draw indices as u32 on every target. A native usize advances StdRng
    // differently from wasm32, changing all subsequent assignments.
    let n_tiers = DISCOUNT_TIERS_CENTS.len() as f64;
    let uniform_prob = 1.0 / n_tiers;

    // 30% pure uniform random holdout for unbiased causal inference & intent leaderboard.
    if rng.gen::<f64>() < RANDOM_HOLDOUT_PROB {
        let idx = rng.gen_range(0..DISCOUNT_TIERS_CENTS.len() as u32) as usize;
        return AssignmentDecision {
            arm: "random_holdout".to_string(),
            discount_cents: DISCOUNT_TIERS_CENTS[idx],
            propensity_score: uniform_prob,
            is_exploration: true,
            policy_version: policy_version.to_string(),
            segment,
        };
    }

    // Oneshot protection: underwater discount arms are never eligible for bandit selection
    // (random holdout already draws exclusively from `DISCOUNT_TIERS_CENTS`).
    let eligible_count = segment_posteriors
        .iter()
        .filter(|a| a.is_eligible())
        .count();

    // 10% internal uniform exploration floor (pity timer) inside the bandit arm so no tier starves
    let explore_roll = rng.gen::<f64>() < BANDIT_EXPLORE_FLOOR;
    if eligible_count == 0 {
        let idx = rng.gen_range(0..DISCOUNT_TIERS_CENTS.len() as u32) as usize;
        return AssignmentDecision {
            arm: "bandit".to_string(),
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
    let eligible_uniform = 1.0 / (eligible_count as f64);

    if explore_roll {
        let idx = rng.gen_range(0..eligible_count as u32) as usize;
        let d = segment_posteriors
            .iter()
            .filter(|a| a.is_eligible())
            .nth(idx)
            .map_or(DISCOUNT_TIERS_CENTS[0], |a| a.discount_cents);
        let ts_p = *win_probs.get(&d).unwrap_or(&0.0);
        let p = BANDIT_EXPLORE_FLOOR * eligible_uniform + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p;
        return AssignmentDecision {
            arm: "bandit".to_string(),
            discount_cents: d,
            propensity_score: p.clamp(BANDIT_EXPLORE_FLOOR * eligible_uniform, 1.0),
            is_exploration: true,
            policy_version: policy_version.to_string(),
            segment,
        };
    }

    // Thompson-Sample expected net contribution over eligible arms only.
    let mut picked = false;
    let mut best_discount = DISCOUNT_TIERS_CENTS[0];
    let mut best_ev = f64::NEG_INFINITY;
    for arm in segment_posteriors.iter().filter(|a| a.is_eligible()) {
        let theta = sample_beta(rng, arm.alpha, arm.beta);
        let ev = theta * arm.margin_cents();
        if !picked || ev > best_ev {
            picked = true;
            best_ev = ev;
            best_discount = arm.discount_cents;
        }
    }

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
    let mut policy = BanditPolicy::default_prior_uncached(next_version);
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
        let computed_probs;
        let raw_win_probs: &BTreeMap<i64, f64> = match policy.cached_win_probs(seg) {
            Some(c) => c,
            None => {
                computed_probs = thompson_win_probabilities(arms);
                &computed_probs
            }
        };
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
            total_obs = total_obs.saturating_add(obs_n);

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

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::StdRng;
    use rand::SeedableRng;

    #[test]
    fn cached_win_probs_match_exact_thompson_quadrature() {
        let prior = BanditPolicy::default_prior("v1-test");
        for &seg in SegmentKey::all() {
            let expected = thompson_win_probabilities(prior.arms_for(seg));
            assert_eq!(prior.cached_win_probs(seg), Some(&expected));
            let total: f64 = expected.values().sum();
            assert!((total - 1.0).abs() < 1e-9);
            for &p in expected.values() {
                assert!(p.is_finite() && (0.0..=1.0).contains(&p));
            }
        }

        // Exact analytical check: Beta(1, 1) on $3 ($11 margin) vs $10 ($4 margin)
        // yields P(11*U1 > 4*U2) = 9/11 and P(4*U2 > 11*U1) = 2/11.
        let uniform_pair = [
            BetaArm {
                discount_cents: 300,
                alpha: 1.0,
                beta: 1.0,
            },
            BetaArm {
                discount_cents: 1000,
                alpha: 1.0,
                beta: 1.0,
            },
        ];
        let pair_probs = thompson_win_probabilities(&uniform_pair);
        let p_300 = pair_probs.get(&300).copied().unwrap_or(-1.0);
        let p_1000 = pair_probs.get(&1000).copied().unwrap_or(-1.0);
        assert!((p_300 - (9.0 / 11.0)).abs() < 5e-3);
        assert!((p_1000 - (2.0 / 11.0)).abs() < 5e-3);
        assert!((p_300 + p_1000 - 1.0).abs() < 1e-9);

        let obs = [
            OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 300,
                converted_7d: true,
            },
            OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 1000,
                converted_7d: false,
            },
        ];
        let refit = refit_from_observations(&obs, "v2-test");
        for &seg in SegmentKey::all() {
            let expected = thompson_win_probabilities(refit.arms_for(seg));
            assert_eq!(refit.cached_win_probs(seg), Some(&expected));
        }
    }

    #[test]
    fn margin_cents_and_total_observations_saturate_without_overflow() {
        let min_arm = BetaArm {
            discount_cents: i64::MIN,
            alpha: 1.0,
            beta: 1.0,
        };
        let min_margin = min_arm.margin_cents();
        assert!(min_margin.is_finite());
        assert_eq!(min_margin.to_bits(), (i64::MAX as f64).to_bits());

        let max_arm = BetaArm {
            discount_cents: i64::MAX,
            alpha: 1.0,
            beta: 1.0,
        };
        assert!(max_arm.margin_cents().is_finite() && max_arm.margin_cents() < 0.0);

        assert!((BetaArm::new_prior(300).margin_cents() - 1100.0).abs() < 1e-9);
        assert!((BetaArm::new_prior(600).margin_cents() - 800.0).abs() < 1e-9);
        assert!((BetaArm::new_prior(1000).margin_cents() - 400.0).abs() < 1e-9);

        let mut policy = BanditPolicy::default_prior("v-sat");
        if let Some(arms) = policy.arms.get_mut(&SegmentKey::HighIntentLowFriction) {
            for arm in arms {
                arm.alpha = (usize::MAX as f64) * 2.0;
                arm.beta = 10.0;
            }
        }
        let summary = policy_allocation_summary(&policy);
        let high_intent = summary
            .iter()
            .find(|row| row.segment == SegmentKey::HighIntentLowFriction);
        assert_eq!(
            high_intent.map(|row| row.total_observations),
            Some(usize::MAX)
        );
    }

    #[test]
    fn thompson_win_probabilities_sums_duplicate_discount_tiers() {
        let duplicate_arms = [
            BetaArm {
                discount_cents: 300,
                alpha: 15.0,
                beta: 35.0,
            },
            BetaArm {
                discount_cents: 300,
                alpha: 15.0,
                beta: 35.0,
            },
            BetaArm {
                discount_cents: 600,
                alpha: 18.0,
                beta: 32.0,
            },
            BetaArm {
                discount_cents: 1500,
                alpha: 500.0,
                beta: 1.0,
            },
        ];

        let probs = thompson_win_probabilities(&duplicate_arms);
        assert_eq!(probs.len(), 3);
        let p_300 = probs.get(&300).copied().unwrap_or(-1.0);
        let p_600 = probs.get(&600).copied().unwrap_or(-1.0);
        let p_1500 = probs.get(&1500).copied().unwrap_or(-1.0);
        assert!(p_300 > 0.0 && p_300 <= 1.0);
        assert!((0.0..=1.0).contains(&p_600));
        assert!(p_1500.abs() < 1e-12);
        let total: f64 = probs.values().sum();
        assert!((total - 1.0).abs() < 1e-9);

        let same_tier_only = [
            BetaArm {
                discount_cents: 600,
                alpha: 12.0,
                beta: 28.0,
            },
            BetaArm {
                discount_cents: 600,
                alpha: 12.0,
                beta: 28.0,
            },
        ];
        let same_probs = thompson_win_probabilities(&same_tier_only);
        assert_eq!(same_probs.len(), 1);
        let p_only = same_probs.get(&600).copied().unwrap_or(-1.0);
        assert!((p_only - 1.0).abs() < 1e-12);

        // Overflow fallback (> STACK_TIER_CAP eligible arms) sums duplicate tiers cleanly.
        let overflow_arms = [
            BetaArm {
                discount_cents: 300,
                alpha: 10.0,
                beta: 30.0,
            },
            BetaArm {
                discount_cents: 300,
                alpha: 12.0,
                beta: 28.0,
            },
            BetaArm {
                discount_cents: 600,
                alpha: 15.0,
                beta: 25.0,
            },
            BetaArm {
                discount_cents: 1000,
                alpha: 20.0,
                beta: 20.0,
            },
            BetaArm {
                discount_cents: 1800,
                alpha: 99.0,
                beta: 1.0,
            },
        ];
        let ov_probs = thompson_win_probabilities(&overflow_arms);
        assert_eq!(ov_probs.len(), 4);
        assert!(ov_probs.get(&1800).copied().unwrap_or(-1.0).abs() < 1e-12);
        let ov_total: f64 = ov_probs.values().sum();
        assert!((ov_total - 1.0).abs() < 1e-9);
    }

    #[test]
    fn uniform_assignments_advance_the_wasm_u32_stream() {
        let segment = SegmentKey::PriceSensitiveReady;
        let policy = BanditPolicy::default_prior("stream");
        let mut seen = [false; 3];
        for seed in 0..256 {
            let mut rng = StdRng::seed_from_u64(seed);
            let mut reference = rng.clone();
            let holdout = reference.gen::<f64>() < RANDOM_HOLDOUT_PROB;
            let explore = !holdout && reference.gen::<f64>() < BANDIT_EXPLORE_FLOOR;
            let arms = if holdout || explore {
                policy.arms_for(segment)
            } else {
                &[] // Exercise the uniform fallback when no arms qualify.
            };
            seen[if holdout {
                0
            } else if explore {
                1
            } else {
                2
            }] = true;
            let expected = reference.gen_range(0..DISCOUNT_TIERS_CENTS.len() as u32);
            let decision = assign_discount_with_segment(
                &mut rng,
                arms,
                policy.cached_win_probs(segment),
                "stream",
                segment,
            );
            assert_eq!(
                decision.discount_cents,
                DISCOUNT_TIERS_CENTS[expected as usize]
            );
            assert_eq!(rng.gen::<u64>(), reference.gen::<u64>());
        }
        assert_eq!(seen, [true; 3]);
    }

    #[test]
    fn assign_discount_for_context_holdout_and_bandit_preserve_invariants() {
        let policy = BanditPolicy::default_prior("v-ctx");
        let answers: BTreeMap<usize, usize> = BTreeMap::from([(2, 1), (4, 1), (5, 0), (6, 0)]);
        let mut rng = StdRng::seed_from_u64(0xC05E_AE20_2612);
        let mut holdout = 0_usize;
        let mut bandit = 0_usize;
        let expected_holdout_p = 1.0 / (DISCOUNT_TIERS_CENTS.len() as f64);
        for _ in 0..500 {
            let decision = assign_discount_for_context(&mut rng, &policy, &answers);
            assert!(is_valid_discount_tier(decision.discount_cents));
            assert!(
                decision.propensity_score.is_finite()
                    && decision.propensity_score > 0.0
                    && decision.propensity_score <= 1.0
            );
            assert_eq!(decision.segment, SegmentKey::PriceSensitiveReady);
            if decision.arm == "random_holdout" {
                holdout += 1;
                assert!(decision.is_exploration);
                assert!((decision.propensity_score - expected_holdout_p).abs() < 1e-12);
            } else {
                assert_eq!(decision.arm, "bandit");
                bandit += 1;
            }
        }
        assert!(holdout > 80 && bandit > 250);
    }
}
