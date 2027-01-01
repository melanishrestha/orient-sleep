use crate::{sample_beta, sample_standard_normal};
use causal_engine::{
    empirical_bayes_beta_prior, exact_beta_win_probs, sigmoid, HierarchicalBetaPrior,
    LaplaceLogisticModel, SparseExample,
};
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

/// Sparse feature count for the strictly commercial contextual pricing model:
/// `q3` (0..4), `q5` (4..8), `q6` (8..12), `q7` (12..16), `discount_tier` (16..19),
/// `q6 x tier` (19..31), `q7 x tier` (31..43), `q5 x tier` (43..55).
/// Clinical/symptom steps Q1 (0), Q2 (1), Q4 (3) are structurally excluded.
pub const CONTEXTUAL_PRICING_FEATURES: usize = 55;

const STACK_TIER_CAP: usize = DISCOUNT_TIERS_CENTS.len();
const CONTEXTUAL_TS_DRAWS: usize = 256;
const EB_MIN_OBSERVATIONS: usize = 30;
const CONTEXTUAL_MIN_OBSERVATIONS: usize = 90;
const CONTEXTUAL_MIN_CLASS_COUNT: usize = 10;
const RECENCY_HALF_LIFE_DAYS: f64 = 28.0;

/// Extract strictly commercial answers `[q3 (2), q5 (4), q6 (5), q7 (6)]`,
/// defaulting identically to `SegmentKey::from_answers` and clamped to `0..=3`.
fn extract_commercial_answers(answers: &BTreeMap<usize, usize>) -> [usize; 4] {
    [
        answers.get(&2).copied().unwrap_or(0).min(3),
        answers.get(&4).copied().unwrap_or(3).min(3),
        answers.get(&5).copied().unwrap_or(1).min(3),
        answers.get(&6).copied().unwrap_or(2).min(3),
    ]
}

fn discount_tier_index(discount_cents: i64) -> Option<usize> {
    DISCOUNT_TIERS_CENTS
        .iter()
        .position(|&tier| tier == discount_cents)
}

fn tier_margin_cents(discount_cents: i64) -> f64 {
    TEST_PRICE_CENTS
        .saturating_sub(ESTIMATED_COGS_CENTS)
        .saturating_sub(discount_cents) as f64
}

fn observation_weight(age_days: Option<f64>) -> f64 {
    age_days.map_or(1.0, |d| {
        if d.is_finite() {
            0.5_f64
                .powf(d.max(0.0) / RECENCY_HALF_LIFE_DAYS)
                .clamp(0.25, 1.0)
        } else {
            1.0
        }
    })
}

/// Encode strictly commercial `[q3, q5, q6, q7]` and `discount_cents` into the 55-feature space.
/// Never reads clinical/symptom answers Q1 (0), Q2 (1), or Q4 (3).
pub fn commercial_pricing_features_from_array(
    commercial: [usize; 4],
    discount_cents: i64,
) -> Vec<usize> {
    let q3 = commercial[0].min(3);
    let q5 = commercial[1].min(3);
    let q6 = commercial[2].min(3);
    let q7 = commercial[3].min(3);
    let mut feats = Vec::with_capacity(8);
    feats.push(q3);
    feats.push(4 + q5);
    feats.push(8 + q6);
    feats.push(12 + q7);
    if let Some(tier_idx) = discount_tier_index(discount_cents) {
        if tier_idx < 3 {
            feats.push(16 + tier_idx);
            feats.push(19 + q6 * 3 + tier_idx);
            feats.push(31 + q7 * 3 + tier_idx);
            feats.push(43 + q5 * 3 + tier_idx);
        }
    }
    feats
}

/// Encode strictly commercial answers from `answers` and `discount_cents` into the 55-feature space.
/// Extracts `[q3, q5, q6, q7]` first so clinical steps Q1 (0), Q2 (1), Q4 (3) cannot leak.
pub fn commercial_pricing_features(
    answers: &BTreeMap<usize, usize>,
    discount_cents: i64,
) -> Vec<usize> {
    commercial_pricing_features_from_array(extract_commercial_answers(answers), discount_cents)
}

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

    pub fn from_str_key(s: &str) -> Option<Self> {
        match s {
            "high_intent_low_friction" => Some(Self::HighIntentLowFriction),
            "price_sensitive_ready" => Some(Self::PriceSensitiveReady),
            "moderate_intent_invested" => Some(Self::ModerateIntentInvested),
            "skeptical_comparing" => Some(Self::SkepticalComparing),
            "curious_browser" => Some(Self::CuriousBrowser),
            _ => None,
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
        tier_margin_cents(self.discount_cents)
    }

    pub fn expected_net_contribution_cents(&self) -> f64 {
        self.mean() * self.margin_cents()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct OfferObservation {
    pub segment: SegmentKey,
    pub discount_cents: i64,
    pub converted_7d: bool,
    pub age_days: Option<f64>,
    /// Strictly `[q3, q5, q6, q7]` (steps 2, 4, 5, 6); clinical steps are never stored here.
    pub commercial_answers: Option<[usize; 4]>,
}

impl OfferObservation {
    pub fn from_answers(
        answers: &BTreeMap<usize, usize>,
        discount_cents: i64,
        converted_7d: bool,
    ) -> Self {
        Self::from_answers_with_age(answers, discount_cents, converted_7d, None)
    }

    pub fn from_answers_with_age(
        answers: &BTreeMap<usize, usize>,
        discount_cents: i64,
        converted_7d: bool,
        age_days: Option<f64>,
    ) -> Self {
        Self {
            segment: SegmentKey::from_answers(answers),
            discount_cents,
            converted_7d,
            age_days,
            commercial_answers: Some(extract_commercial_answers(answers)),
        }
    }
}

/// Deterministic RNG seed hashed strictly from clamped commercial answers `[q3, q5, q6, q7]`.
fn commercial_seed(commercial: [usize; 4]) -> u64 {
    let packed = (commercial[0].min(3)
        | (commercial[1].min(3) << 2)
        | (commercial[2].min(3) << 4)
        | (commercial[3].min(3) << 6)) as u64;
    0xC05E_7A11_5EED_0000_u64 ^ packed.wrapping_mul(0x9E37_79B9_7F4A_7C15)
}

fn eligible_tier_features(commercial: [usize; 4]) -> Vec<(i64, Vec<usize>, f64)> {
    DISCOUNT_TIERS_CENTS
        .iter()
        .copied()
        .filter(|&d| is_valid_discount_tier(d))
        .map(|d| {
            (
                d,
                commercial_pricing_features_from_array(commercial, d),
                tier_margin_cents(d),
            )
        })
        .collect()
}

fn best_tier_for_mvn(
    mu: &[f64; 3],
    chol_r: &[[f64; 3]; 3],
    temp: f64,
    candidates: &[(i64, Vec<usize>, f64)],
    k: usize,
    z: &[f64; 3],
) -> i64 {
    let mut best_d = DISCOUNT_TIERS_CENTS[0];
    let mut best_ev = f64::NEG_INFINITY;
    let mut picked = false;
    for (c, (d, _, margin)) in candidates.iter().take(k).enumerate() {
        let mut logit = mu[c];
        for (j, &zj) in z.iter().enumerate().take(c + 1) {
            logit += chol_r[c][j] * zj;
        }
        let ev = sigmoid(logit / temp) * margin;
        if !picked || ev > best_ev {
            picked = true;
            best_ev = ev;
            best_d = *d;
        }
    }
    best_d
}

fn best_tier_for_means(
    mu: &[f64; 3],
    temp: f64,
    candidates: &[(i64, Vec<usize>, f64)],
    k: usize,
) -> i64 {
    let mut best_d = DISCOUNT_TIERS_CENTS[0];
    let mut best_ev = f64::NEG_INFINITY;
    let mut picked = false;
    for (c, (d, _, margin)) in candidates.iter().take(k).enumerate() {
        let ev = sigmoid(mu[c] / temp) * margin;
        if !picked || ev > best_ev {
            picked = true;
            best_ev = ev;
            best_d = *d;
        }
    }
    best_d
}

fn dedup_active_indices(features: &[usize], max_feat: usize) -> Vec<usize> {
    let mut active = Vec::with_capacity(features.len().saturating_add(1));
    active.push(0);
    for &f in features {
        if f < max_feat {
            if let Some(idx) = f.checked_add(1) {
                if !active.contains(&idx) {
                    active.push(idx);
                }
            }
        }
    }
    active
}

/// Strictly commercial contextual logistic pricing model with Laplace posterior uncertainty.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextualPricingModel {
    pub intercept: f64,
    pub weights: Vec<f64>,
    pub temperature: f64,
    #[serde(default)]
    pub calibration_bias: f64,
    #[serde(default)]
    pub chol_l: Vec<f64>,
    pub trained_n: usize,
    pub cv_roc_auc: f64,
    pub cv_brier: f64,
}

impl ContextualPricingModel {
    fn from_laplace(laplace: &LaplaceLogisticModel, trained_n: usize) -> Self {
        let cal = laplace.calibration();
        let model = laplace.model();
        Self {
            intercept: model.intercept,
            weights: model.weights.clone(),
            temperature: laplace.safe_temperature(),
            calibration_bias: laplace.safe_bias(),
            chol_l: laplace.chol_l.clone(),
            trained_n,
            cv_roc_auc: cal.roc_auc,
            cv_brier: cal.brier_score,
        }
    }

    fn safe_temperature(&self) -> f64 {
        if self.temperature.is_finite() && self.temperature > 0.0 {
            self.temperature.clamp(0.5, 2.5)
        } else {
            1.0
        }
    }

    fn safe_bias(&self) -> f64 {
        if self.calibration_bias.is_finite() {
            self.calibration_bias.clamp(-1.5, 1.5)
        } else {
            0.0
        }
    }

    fn solve_forward(&self, dim: usize, features: &[usize]) -> Option<Vec<f64>> {
        let active = dedup_active_indices(features, self.weights.len());
        let mut v = vec![0.0_f64; dim];
        for &idx in &active {
            if let Some(slot) = v.get_mut(idx) {
                *slot = 1.0;
            }
        }
        for i in 0..dim {
            let row_offset = i.checked_mul(dim)?;
            let row_l_i = self.chol_l.get(row_offset..row_offset + dim)?;
            let l_ii = row_l_i.get(i).copied()?;
            if !l_ii.is_finite() || l_ii <= 1e-12 {
                return None;
            }
            let dot: f64 = row_l_i
                .get(..i)?
                .iter()
                .zip(v.get(..i)?.iter())
                .map(|(&lik, &vk)| lik * vk)
                .sum();
            let sum = v.get(i).copied()? - dot;
            let vi = sum / l_ii;
            if !vi.is_finite() {
                return None;
            }
            if let Some(slot) = v.get_mut(i) {
                *slot = vi;
            }
        }
        Some(v)
    }

    #[inline(never)]
    fn forward_var(&self, features: &[usize]) -> f64 {
        let Some(dim) = self.weights.len().checked_add(1) else {
            return 0.0;
        };
        if dim.checked_mul(dim) != Some(self.chol_l.len()) {
            return 0.0;
        }
        let Some(v) = self.solve_forward(dim, features) else {
            return 0.0;
        };
        let var: f64 = v.iter().map(|&vi| vi * vi).sum();
        if var.is_finite() && var >= 0.0 {
            var
        } else {
            0.0
        }
    }

    /// Exact `k x k` posterior Gaussian projection `(mu, chol_r, k)` for up to 3 candidate tiers.
    /// Returns `None` for the covariance factor when `chol_l` is absent or non-finite.
    #[inline(never)]
    fn candidate_mvn_params(
        &self,
        candidates: &[(i64, Vec<usize>, f64)],
    ) -> ([f64; 3], Option<[[f64; 3]; 3]>, usize) {
        let k = candidates.len().min(3);
        let mut mu = [0.0_f64; 3];
        let t = self.safe_temperature();
        let bias = self.safe_bias();
        for (c, (_, feats, _)) in candidates.iter().take(k).enumerate() {
            let mut raw = self.intercept;
            for &f in feats {
                if let Some(&w) = self.weights.get(f) {
                    raw += w;
                }
            }
            let m = if raw.is_finite() { raw } else { 0.0 };
            mu[c] = m + bias * t;
        }
        let Some(dim) = self.weights.len().checked_add(1) else {
            return (mu, None, k);
        };
        if k == 0 || dim.checked_mul(dim) != Some(self.chol_l.len()) {
            return (mu, None, k);
        }

        let mut vs: [Vec<f64>; 3] = [Vec::new(), Vec::new(), Vec::new()];
        for (c, (_, feats, _)) in candidates.iter().take(k).enumerate() {
            let Some(v) = self.solve_forward(dim, feats) else {
                return (mu, None, k);
            };
            vs[c] = v;
        }

        let mut cov = [[0.0_f64; 3]; 3];
        for a in 0..k {
            for b in 0..=a {
                let d: f64 = vs[a]
                    .iter()
                    .zip(vs[b].iter())
                    .map(|(&va, &vb)| va * vb)
                    .sum();
                if !d.is_finite() {
                    return (mu, None, k);
                }
                cov[a][b] = d;
                cov[b][a] = d;
            }
        }

        // Exact tiny k<=3 lower-triangular Cholesky with 1e-12 floor for semi-definite pairs.
        let mut r = [[0.0_f64; 3]; 3];
        for i in 0..k {
            for j in 0..=i {
                let mut s = cov[i][j];
                for t in 0..j {
                    s -= r[i][t] * r[j][t];
                }
                if i == j {
                    r[i][j] = s.max(1e-12).sqrt();
                } else {
                    let rjj = r[j][j];
                    if !rjj.is_finite() || rjj <= 1e-12 {
                        r[i][j] = 0.0;
                    } else {
                        r[i][j] = s / rjj;
                    }
                }
            }
        }
        (mu, Some(r), k)
    }

    #[inline(never)]
    pub fn predict_tier_prob(&self, answers: &BTreeMap<usize, usize>, discount_cents: i64) -> f64 {
        let feats = commercial_pricing_features(answers, discount_cents);
        let mut raw_mu = self.intercept;
        for &f in &feats {
            if let Some(&w) = self.weights.get(f) {
                raw_mu += w;
            }
        }
        let mu = if raw_mu.is_finite() { raw_mu } else { 0.0 };
        let var = self.forward_var(&feats);
        let t = self.safe_temperature();
        let bias = self.safe_bias();
        let logit_mean = mu / t + bias;
        let raw_logit_var = (var / (t * t)).max(0.0);
        let logit_var = if raw_logit_var.is_finite() {
            raw_logit_var
        } else {
            0.0
        };
        let denom = (1.0 + std::f64::consts::FRAC_PI_8 * logit_var).sqrt();
        sigmoid(logit_mean / denom)
    }

    #[inline(never)]
    fn win_probs_from_mvn(
        &self,
        commercial: [usize; 4],
        candidates: &[(i64, Vec<usize>, f64)],
        mu: &[f64; 3],
        chol_r: Option<&[[f64; 3]; 3]>,
        k: usize,
    ) -> [f64; 3] {
        let mut probs = [0.0_f64; 3];
        if candidates.is_empty() || k == 0 {
            let uniform = 1.0 / (DISCOUNT_TIERS_CENTS.len() as f64);
            return [uniform; 3];
        }
        let temp = self.safe_temperature();
        let Some(r) = chol_r else {
            let best_d = best_tier_for_means(mu, temp, candidates, k);
            if let Some(idx) = discount_tier_index(best_d) {
                if let Some(slot) = probs.get_mut(idx) {
                    *slot = 1.0;
                }
            }
            return probs;
        };
        let mut rng = StdRng::seed_from_u64(commercial_seed(commercial));
        let inv_draws = 1.0 / (CONTEXTUAL_TS_DRAWS as f64);
        for _ in 0..CONTEXTUAL_TS_DRAWS {
            let mut z = [0.0_f64; 3];
            for z_slot in z.iter_mut().take(k) {
                *z_slot = sample_standard_normal(&mut rng);
            }
            let best_d = best_tier_for_mvn(mu, r, temp, candidates, k, &z);
            if let Some(idx) = discount_tier_index(best_d) {
                if let Some(slot) = probs.get_mut(idx) {
                    *slot += inv_draws;
                }
            }
        }
        let sum: f64 = probs.iter().sum();
        if sum > 0.0 && sum.is_finite() {
            for p in &mut probs {
                *p /= sum;
            }
        } else {
            let uniform = 1.0 / (candidates.len() as f64);
            for &(d, _, _) in candidates {
                if let Some(idx) = discount_tier_index(d) {
                    if let Some(slot) = probs.get_mut(idx) {
                        *slot = uniform;
                    }
                }
            }
        }
        probs
    }

    #[inline(never)]
    fn win_probabilities_for_candidates(
        &self,
        commercial: [usize; 4],
        candidates: &[(i64, Vec<usize>, f64)],
    ) -> [f64; 3] {
        let (mu, chol_r, k) = self.candidate_mvn_params(candidates);
        self.win_probs_from_mvn(commercial, candidates, &mu, chol_r.as_ref(), k)
    }

    /// Deterministic 256-draw Laplace posterior Thompson win probabilities over eligible tiers,
    /// seeded strictly from commercial answers `[q3, q5, q6, q7]`.
    pub fn win_probabilities(&self, answers: &BTreeMap<usize, usize>) -> BTreeMap<i64, f64> {
        let commercial = extract_commercial_answers(answers);
        let candidates = eligible_tier_features(commercial);
        let probs = self.win_probabilities_for_candidates(commercial, &candidates);
        DISCOUNT_TIERS_CENTS.into_iter().zip(probs).collect()
    }

    #[inline(never)]
    fn thompson_pick_for_candidates<R: Rng>(
        &self,
        rng: &mut R,
        commercial: [usize; 4],
        candidates: &[(i64, Vec<usize>, f64)],
    ) -> (i64, [f64; 3]) {
        let temp = self.safe_temperature();
        let (mu, chol_r, k) = self.candidate_mvn_params(candidates);
        let best_d = match chol_r.as_ref() {
            Some(r) => {
                let mut z = [0.0_f64; 3];
                for z_slot in z.iter_mut().take(k) {
                    *z_slot = sample_standard_normal(rng);
                }
                best_tier_for_mvn(&mu, r, temp, candidates, k, &z)
            }
            None => best_tier_for_means(&mu, temp, candidates, k),
        };
        let win_probs = self.win_probs_from_mvn(commercial, candidates, &mu, chol_r.as_ref(), k);
        (best_d, win_probs)
    }

    /// Draw a single Laplace posterior parameter vector and pick the eligible tier maximizing
    /// expected net margin, returning `(best_discount_cents, win_probabilities)`.
    #[inline(never)]
    pub fn thompson_pick<R: Rng>(
        &self,
        rng: &mut R,
        answers: &BTreeMap<usize, usize>,
    ) -> (i64, BTreeMap<i64, f64>) {
        let commercial = extract_commercial_answers(answers);
        let candidates = eligible_tier_features(commercial);
        let (best_d, probs) = self.thompson_pick_for_candidates(rng, commercial, &candidates);
        (
            best_d,
            DISCOUNT_TIERS_CENTS.into_iter().zip(probs).collect(),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BanditPolicy {
    pub policy_version: String,
    pub prior_alpha: f64,
    pub prior_beta: f64,
    pub arms: BTreeMap<SegmentKey, Vec<BetaArm>>,
    #[serde(default)]
    pub contextual_model: Option<ContextualPricingModel>,
    #[serde(default)]
    pub hierarchical_priors: Option<[f64; 6]>, // [a300, b300, a600, b600, a1000, b1000]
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
            contextual_model: None,
            hierarchical_priors: None,
            win_probs_cache: BTreeMap::new(),
        }
    }

    pub fn default_prior(policy_version: &str) -> Self {
        let mut policy = Self::default_prior_uncached(policy_version);
        policy.rebuild_win_probs_cache();
        policy
    }

    pub fn from_parts(
        policy_version: String,
        prior_alpha: f64,
        prior_beta: f64,
        arms: BTreeMap<SegmentKey, Vec<BetaArm>>,
        contextual_model: Option<ContextualPricingModel>,
        hierarchical_priors: Option<[f64; 6]>,
    ) -> Self {
        let mut policy = Self {
            policy_version,
            prior_alpha,
            prior_beta,
            arms,
            contextual_model,
            hierarchical_priors,
            win_probs_cache: BTreeMap::new(),
        };
        policy.rebuild_win_probs_cache();
        policy
    }

    fn hierarchical_prior_for_tier(&self, discount_cents: i64) -> Option<(f64, f64)> {
        let [a300, b300, a600, b600, a1000, b1000] = self.hierarchical_priors?;
        match discount_cents {
            300 => Some((a300, b300)),
            600 => Some((a600, b600)),
            1000 => Some((a1000, b1000)),
            _ => None,
        }
    }

    pub fn pricing_mode(&self) -> &'static str {
        if self.contextual_model.is_some() {
            "contextual_laplace_ts"
        } else if self.hierarchical_priors.is_some() {
            "hierarchical_eb_ts"
        } else {
            "beta_ts"
        }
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

fn blended_propensity(win_probs: &[f64; 3], discount_cents: i64, eligible_uniform: f64) -> f64 {
    let min_propensity = BANDIT_EXPLORE_FLOOR * eligible_uniform;
    let raw_ts = discount_tier_index(discount_cents)
        .and_then(|idx| win_probs.get(idx).copied())
        .unwrap_or(0.0);
    let ts_p = if raw_ts.is_finite() {
        raw_ts.clamp(0.0, 1.0)
    } else {
        0.0
    };
    (min_propensity + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p).clamp(min_propensity, 1.0)
}

/// Contextual discount assignment using the fitted strictly commercial Laplace model when active,
/// otherwise delegating directly to [`assign_discount_for_context`].
/// Preserves the 30% pure random holdout and 10% internal uniform exploration floor.
pub fn assign_discount_with_answers<R: Rng>(
    rng: &mut R,
    policy: &BanditPolicy,
    answers: &BTreeMap<usize, usize>,
) -> AssignmentDecision {
    let Some(ref ctx_model) = policy.contextual_model else {
        return assign_discount_for_context(rng, policy, answers);
    };
    let segment = SegmentKey::from_answers(answers);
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
            policy_version: policy.policy_version.clone(),
            segment,
        };
    }

    let commercial = extract_commercial_answers(answers);
    let candidates = eligible_tier_features(commercial);
    if candidates.is_empty() {
        let idx = rng.gen_range(0..DISCOUNT_TIERS_CENTS.len() as u32) as usize;
        return AssignmentDecision {
            arm: "bandit".to_string(),
            discount_cents: DISCOUNT_TIERS_CENTS[idx],
            propensity_score: uniform_prob,
            is_exploration: true,
            policy_version: policy.policy_version.clone(),
            segment,
        };
    }

    let eligible_count = candidates.len();
    let eligible_uniform = 1.0 / (eligible_count as f64);
    let explore_roll = rng.gen::<f64>() < BANDIT_EXPLORE_FLOOR;

    if explore_roll {
        let idx = rng.gen_range(0..eligible_count as u32) as usize;
        let d = candidates.get(idx).map_or(DISCOUNT_TIERS_CENTS[0], |c| c.0);
        let win_probs = ctx_model.win_probabilities_for_candidates(commercial, &candidates);
        return AssignmentDecision {
            arm: "bandit".to_string(),
            discount_cents: d,
            propensity_score: blended_propensity(&win_probs, d, eligible_uniform),
            is_exploration: true,
            policy_version: policy.policy_version.clone(),
            segment,
        };
    }

    let (best_discount, win_probs) =
        ctx_model.thompson_pick_for_candidates(rng, commercial, &candidates);
    AssignmentDecision {
        arm: "bandit".to_string(),
        discount_cents: best_discount,
        propensity_score: blended_propensity(&win_probs, best_discount, eligible_uniform),
        is_exploration: false,
        policy_version: policy.policy_version.clone(),
        segment,
    }
}

/// Refit Beta posteriors (with 28-day half-life recency decay and empirical-Bayes hierarchical
/// priors for `n >= 30`) and, when sufficient commercial-only observations pass CV gating, fit the
/// strictly commercial Laplace contextual pricing model.
pub fn refit_from_observations(obs: &[OfferObservation], next_version: &str) -> BanditPolicy {
    let mut policy = BanditPolicy::default_prior_uncached(next_version);
    let mut weighted_counts: BTreeMap<(SegmentKey, i64), (f64, f64)> = BTreeMap::new();
    let mut examples: Vec<SparseExample> = Vec::new();
    let mut ctx_pos = 0_usize;
    let mut ctx_neg = 0_usize;

    for o in obs {
        if !is_valid_discount_tier(o.discount_cents)
            || discount_tier_index(o.discount_cents).is_none()
        {
            continue;
        }
        let w = observation_weight(o.age_days);
        let entry = weighted_counts
            .entry((o.segment, o.discount_cents))
            .or_insert((0.0, 0.0));
        if o.converted_7d {
            entry.0 += w;
        } else {
            entry.1 += w;
        }
        if let Some(commercial) = o.commercial_answers {
            if o.converted_7d {
                ctx_pos += 1;
            } else {
                ctx_neg += 1;
            }
            examples.push(SparseExample {
                features: commercial_pricing_features_from_array(commercial, o.discount_cents),
                label: o.converted_7d,
                weight: w,
            });
        }
    }

    let use_eb = obs.len() >= EB_MIN_OBSERVATIONS;
    let w_eb = ((obs.len() as f64 - 29.0) / 120.0).clamp(0.0, 0.5);
    let mut eb_300 = prior_for_discount(300);
    let mut eb_600 = prior_for_discount(600);
    let mut eb_1000 = prior_for_discount(1000);
    for &d in &DISCOUNT_TIERS_CENTS {
        if !is_valid_discount_tier(d) {
            continue;
        }
        let (pa, pb) = prior_for_discount(d);
        let (prior_a, prior_b) = if use_eb {
            let group_counts: Vec<(f64, f64)> = SegmentKey::all()
                .iter()
                .filter_map(|&seg| weighted_counts.get(&(seg, d)).copied())
                .collect();
            let eb: HierarchicalBetaPrior =
                empirical_bayes_beta_prior(&group_counts, pa, pb, 2.5, 8.0);
            let blended_a = (1.0 - w_eb) * pa + w_eb * eb.alpha;
            let blended_b = (1.0 - w_eb) * pb + w_eb * eb.beta;
            match d {
                300 => eb_300 = (blended_a, blended_b),
                600 => eb_600 = (blended_a, blended_b),
                1000 => eb_1000 = (blended_a, blended_b),
                _ => {}
            }
            (blended_a, blended_b)
        } else {
            (pa, pb)
        };
        for &seg in SegmentKey::all() {
            let (succ, fail) = weighted_counts
                .get(&(seg, d))
                .copied()
                .unwrap_or((0.0, 0.0));
            if let Some(arms) = policy.arms.get_mut(&seg) {
                if let Some(arm) = arms
                    .iter_mut()
                    .find(|a| a.discount_cents == d && a.is_eligible())
                {
                    arm.alpha = prior_a + succ;
                    arm.beta = prior_b + fail;
                }
            }
        }
    }
    if use_eb {
        policy.hierarchical_priors =
            Some([eb_300.0, eb_300.1, eb_600.0, eb_600.1, eb_1000.0, eb_1000.1]);
    }

    if examples.len() >= CONTEXTUAL_MIN_OBSERVATIONS
        && ctx_pos >= CONTEXTUAL_MIN_CLASS_COUNT
        && ctx_neg >= CONTEXTUAL_MIN_CLASS_COUNT
    {
        let laplace = LaplaceLogisticModel::train_laplace_auto_calibrated(
            CONTEXTUAL_PRICING_FEATURES,
            &examples,
            60,
        );
        let cal = laplace.calibration();
        if cal.roc_auc.is_finite()
            && cal.brier_score.is_finite()
            && cal.roc_auc >= 0.55
            && cal.brier_score < 0.25
        {
            policy.contextual_model = Some(ContextualPricingModel::from_laplace(
                &laplace,
                examples.len(),
            ));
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

            let (pa, pb) = policy
                .hierarchical_prior_for_tier(arm.discount_cents)
                .unwrap_or_else(|| prior_for_discount(arm.discount_cents));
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

    fn synthetic_contextual_policy() -> BanditPolicy {
        let mut rng = StdRng::seed_from_u64(0xE741_CA10_2026);
        let mut obs = Vec::with_capacity(240);
        for i in 0..240_usize {
            let q3 = i % 4;
            let q5 = (i / 4) % 4;
            let q6 = (i / 16) % 4;
            let q7 = (i / 64) % 4;
            let discount_cents = DISCOUNT_TIERS_CENTS[i % DISCOUNT_TIERS_CENTS.len()];
            let mut p = 0.08_f64;
            if q7 == 0 {
                p += 0.45;
            } else if q7 == 1 {
                p += 0.25;
            }
            if q6 == 3 {
                p += 0.22;
            } else if q6 == 0 && discount_cents == 1000 {
                p += 0.55;
            } else if q6 == 0 && discount_cents == 600 {
                p += 0.18;
            }
            if q5 == 1 || q5 == 2 {
                p += 0.15;
            }
            if q3 == 1 {
                p += 0.08;
            }
            let converted = rng.gen::<f64>() < p.clamp(0.03, 0.95);
            let mut answers = BTreeMap::new();
            answers.insert(0, (i * 3) % 4);
            answers.insert(1, (i * 5) % 4);
            answers.insert(2, q3);
            answers.insert(3, (i * 7) % 4);
            answers.insert(4, q5);
            answers.insert(5, q6);
            answers.insert(6, q7);
            obs.push(OfferObservation::from_answers_with_age(
                &answers,
                discount_cents,
                converted,
                Some((i % 28) as f64),
            ));
        }
        refit_from_observations(&obs, "v-ctx-synth")
    }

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
                age_days: None,
                commercial_answers: None,
            },
            OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 1000,
                converted_7d: false,
                age_days: None,
                commercial_answers: None,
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

    #[test]
    fn exhaustive_clinical_exclusion_16384_paths() {
        let policy = synthetic_contextual_policy();
        assert!(policy.contextual_model.is_some());
        assert_eq!(policy.pricing_mode(), "contextual_laplace_ts");
        let Some(ctx) = policy.contextual_model.as_ref() else {
            return;
        };
        assert!(ctx.trained_n >= 120);
        assert!(ctx.cv_roc_auc >= 0.55 && ctx.cv_brier < 0.25);

        let mut paths_checked = 0_usize;
        let mut win_prob_paths_checked = 0_usize;

        for c_idx in 0..256_usize {
            let q3 = c_idx & 3;
            let q5 = (c_idx >> 2) & 3;
            let q6 = (c_idx >> 4) & 3;
            let q7 = (c_idx >> 6) & 3;
            let base = BTreeMap::from([(2, q3), (4, q5), (5, q6), (6, q7)]);
            let base_seg = SegmentKey::from_answers(&base);
            let base_feats: [Vec<usize>; 3] = [
                commercial_pricing_features(&base, DISCOUNT_TIERS_CENTS[0]),
                commercial_pricing_features(&base, DISCOUNT_TIERS_CENTS[1]),
                commercial_pricing_features(&base, DISCOUNT_TIERS_CENTS[2]),
            ];
            for (tier_idx, feats) in base_feats.iter().enumerate() {
                assert_eq!(
                    feats,
                    &commercial_pricing_features_from_array(
                        [q3, q5, q6, q7],
                        DISCOUNT_TIERS_CENTS[tier_idx]
                    )
                );
                assert!(feats.iter().all(|&idx| idx < CONTEXTUAL_PRICING_FEATURES));
            }
            let base_probs = [
                ctx.predict_tier_prob(&base, DISCOUNT_TIERS_CENTS[0]),
                ctx.predict_tier_prob(&base, DISCOUNT_TIERS_CENTS[1]),
                ctx.predict_tier_prob(&base, DISCOUNT_TIERS_CENTS[2]),
            ];
            for &prob in &base_probs {
                assert!(prob.is_finite() && (0.0..=1.0).contains(&prob));
            }

            // Cover all 4 values of q3, q5, q6, q7 across 16 tuples x 64 clinical = 1,024 full TS checks.
            let check_win_probs = c_idx % 17 == 0;
            let base_wp_bits: Option<Vec<(i64, u64)>> = if check_win_probs {
                let wp = ctx.win_probabilities(&base);
                let total: f64 = wp.values().sum();
                assert!((total - 1.0).abs() < 1e-12);
                assert!(wp
                    .values()
                    .all(|&p| p.is_finite() && (0.0..=1.0).contains(&p)));
                Some(wp.into_iter().map(|(k, v)| (k, v.to_bits())).collect())
            } else {
                None
            };

            for q1 in 0..4_usize {
                for q2 in 0..4_usize {
                    for q4 in 0..4_usize {
                        let mut ans = base.clone();
                        ans.insert(0, q1);
                        ans.insert(1, q2);
                        ans.insert(3, q4);
                        assert_eq!(SegmentKey::from_answers(&ans), base_seg);
                        for (tier_idx, &tier) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
                            assert_eq!(
                                commercial_pricing_features(&ans, tier),
                                base_feats[tier_idx]
                            );
                            assert_eq!(
                                ctx.predict_tier_prob(&ans, tier).to_bits(),
                                base_probs[tier_idx].to_bits()
                            );
                        }
                        if let Some(ref expected_bits) = base_wp_bits {
                            let wp_bits: Vec<(i64, u64)> = ctx
                                .win_probabilities(&ans)
                                .into_iter()
                                .map(|(k, v)| (k, v.to_bits()))
                                .collect();
                            assert_eq!(&wp_bits, expected_bits);
                            win_prob_paths_checked += 1;
                        }
                        paths_checked += 1;
                    }
                }
            }
        }
        assert_eq!(paths_checked, 16_384);
        assert_eq!(win_prob_paths_checked, 1_024);
    }

    #[test]
    fn recency_weighting_attenuates_older_observations() {
        let answers = BTreeMap::from([(2, 1), (4, 1), (5, 3), (6, 0)]);
        let make_batch = |age_days: Option<f64>| -> Vec<OfferObservation> {
            (0..10)
                .map(|_| OfferObservation::from_answers_with_age(&answers, 300, true, age_days))
                .collect()
        };
        let (pa, _) = prior_for_discount(300);
        let alpha_300 = |policy: &BanditPolicy| -> f64 {
            policy
                .arms_for(SegmentKey::HighIntentLowFriction)
                .iter()
                .find(|a| a.discount_cents == 300)
                .map_or(0.0, |a| a.alpha)
        };

        let fresh_a = alpha_300(&refit_from_observations(&make_batch(Some(0.0)), "v-fresh"));
        let neg_a = alpha_300(&refit_from_observations(&make_batch(Some(-5.0)), "v-neg"));
        let none_a = alpha_300(&refit_from_observations(&make_batch(None), "v-none"));
        let nan_a = alpha_300(&refit_from_observations(
            &make_batch(Some(f64::NAN)),
            "v-nan",
        ));
        let half_a = alpha_300(&refit_from_observations(&make_batch(Some(28.0)), "v-half"));
        let old_a = alpha_300(&refit_from_observations(&make_batch(Some(1000.0)), "v-old"));

        assert!((fresh_a - (pa + 10.0)).abs() < 1e-9);
        assert!((neg_a - (pa + 10.0)).abs() < 1e-9);
        assert!((none_a - (pa + 10.0)).abs() < 1e-9);
        assert!((nan_a - (pa + 10.0)).abs() < 1e-9);
        assert!((half_a - (pa + 5.0)).abs() < 1e-9);
        assert!((old_a - (pa + 2.5)).abs() < 1e-9);
        assert!(fresh_a > half_a && half_a > old_a);
    }

    #[test]
    fn cold_start_eb_invariance_below_30_observations() {
        let high_ans = BTreeMap::from([(2, 1), (4, 1), (5, 3), (6, 0)]);
        let low_ans = BTreeMap::from([(2, 0), (4, 3), (5, 1), (6, 3)]);
        let mut obs = Vec::with_capacity(30);
        for i in 0..19 {
            obs.push(OfferObservation::from_answers(&high_ans, 300, i < 15));
        }
        for i in 0..10 {
            obs.push(OfferObservation::from_answers(&low_ans, 300, i < 4));
        }
        assert_eq!(obs.len(), 29);

        let cold = refit_from_observations(&obs, "v-cold-29");
        assert!(cold.hierarchical_priors.is_none());
        assert!(cold.contextual_model.is_none());
        assert_eq!(cold.pricing_mode(), "beta_ts");

        let (pa, pb) = prior_for_discount(300);
        let high_arm = cold
            .arms_for(SegmentKey::HighIntentLowFriction)
            .iter()
            .find(|a| a.discount_cents == 300);
        assert_eq!(
            high_arm.map(|a| (a.alpha, a.beta)),
            Some((pa + 15.0, pb + 4.0))
        );
        let low_arm = cold
            .arms_for(SegmentKey::CuriousBrowser)
            .iter()
            .find(|a| a.discount_cents == 300);
        assert_eq!(
            low_arm.map(|a| (a.alpha, a.beta)),
            Some((pa + 4.0, pb + 6.0))
        );

        // Adding the 30th observation activates empirical-Bayes hierarchical priors.
        obs.push(OfferObservation::from_answers(&high_ans, 300, true));
        assert_eq!(obs.len(), 30);
        let warm = refit_from_observations(&obs, "v-eb-30");
        assert!(warm.hierarchical_priors.is_some());
        assert!(warm.contextual_model.is_none());
        assert_eq!(warm.pricing_mode(), "hierarchical_eb_ts");

        let expected_eb = empirical_bayes_beta_prior(&[(16.0, 4.0), (4.0, 6.0)], pa, pb, 2.5, 8.0);
        let w_eb = ((obs.len() as f64 - 29.0) / 120.0).clamp(0.0, 0.5);
        let expected_a = (1.0 - w_eb) * pa + w_eb * expected_eb.alpha;
        let expected_b = (1.0 - w_eb) * pb + w_eb * expected_eb.beta;
        let stored = warm.hierarchical_prior_for_tier(300);
        assert_eq!(stored, Some((expected_a, expected_b)));
        assert!((expected_a - pa).abs() > 1e-3);
        assert!(expected_eb.concentration <= 8.0 + 1e-9);
    }

    #[test]
    fn assign_discount_with_answers_preserves_holdout_explore_floor_and_margin() {
        let answers = BTreeMap::from([(2, 1), (4, 1), (5, 0), (6, 0)]);

        // Without contextual_model, delegates identically to assign_discount_for_context.
        let fallback_policy = BanditPolicy::default_prior("v-fallback");
        let mut rng_a = StdRng::seed_from_u64(0x777);
        let mut rng_b = StdRng::seed_from_u64(0x777);
        for _ in 0..50 {
            let da = assign_discount_with_answers(&mut rng_a, &fallback_policy, &answers);
            let db = assign_discount_for_context(&mut rng_b, &fallback_policy, &answers);
            assert_eq!(da.arm, db.arm);
            assert_eq!(da.discount_cents, db.discount_cents);
            assert_eq!(da.propensity_score.to_bits(), db.propensity_score.to_bits());
            assert_eq!(da.is_exploration, db.is_exploration);
            assert_eq!(da.segment, db.segment);
        }

        let policy = synthetic_contextual_policy();
        assert!(policy.contextual_model.is_some());
        let mut rng = StdRng::seed_from_u64(0xBEEF_2026_1229);
        let n_tiers = DISCOUNT_TIERS_CENTS.len() as f64;
        let expected_holdout_p = 1.0 / n_tiers;
        let min_bandit_p = BANDIT_EXPLORE_FLOOR / n_tiers;

        let mut holdout = 0_usize;
        let mut bandit = 0_usize;
        let mut explore = 0_usize;
        let mut exploit = 0_usize;
        let mut tier_counts = BTreeMap::new();

        for _ in 0..2000 {
            let d = assign_discount_with_answers(&mut rng, &policy, &answers);
            assert!(is_valid_discount_tier(d.discount_cents));
            assert!(DISCOUNT_TIERS_CENTS.contains(&d.discount_cents));
            assert!(tier_margin_cents(d.discount_cents) >= 400.0);
            assert!(d.propensity_score.is_finite() && d.propensity_score <= 1.0);
            assert_eq!(d.segment, SegmentKey::PriceSensitiveReady);
            *tier_counts.entry(d.discount_cents).or_insert(0_usize) += 1;

            if d.arm == "random_holdout" {
                holdout += 1;
                assert!(d.is_exploration);
                assert!((d.propensity_score - expected_holdout_p).abs() < 1e-12);
            } else {
                assert_eq!(d.arm, "bandit");
                bandit += 1;
                assert!(d.propensity_score >= min_bandit_p - 1e-12);
                if d.is_exploration {
                    explore += 1;
                } else {
                    exploit += 1;
                }
            }
        }

        assert!(holdout > 480 && holdout < 720);
        assert!(bandit > 1200 && explore > 40 && exploit > 900);
        for &tier in &DISCOUNT_TIERS_CENTS {
            assert!(tier_counts.get(&tier).copied().unwrap_or(0) > 0);
        }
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
    fn contextual_pricing_model_calibration_bias_parity() {
        use causal_engine::{LaplaceLogisticModel, SparseExample};
        let examples = vec![
            SparseExample {
                label: true,
                features: vec![0, 4, 8],
                weight: 1.0,
            },
            SparseExample {
                label: false,
                features: vec![1, 5, 9],
                weight: 1.0,
            },
            SparseExample {
                label: true,
                features: vec![2, 6, 10],
                weight: 1.0,
            },
            SparseExample {
                label: false,
                features: vec![3, 7, 11],
                weight: 1.0,
            },
        ];
        let laplace = LaplaceLogisticModel::train_laplace_auto_calibrated(16, &examples, 10);
        let mut model_mut = laplace;
        model_mut.calibrated.temperature = 1.6;
        model_mut.calibrated.calibration_bias = -0.35;

        let contextual = ContextualPricingModel::from_laplace(&model_mut, 100);
        assert!((contextual.temperature - 1.6).abs() < 1e-12);
        assert!((contextual.calibration_bias - (-0.35)).abs() < 1e-12);

        let answers = BTreeMap::from([(2, 1), (4, 1), (5, 0), (6, 0)]);
        let p_contextual = contextual.predict_tier_prob(&answers, 300);

        let feats = commercial_pricing_features(&answers, 300);
        let pi = model_mut.predict_with_interval(&feats);
        assert!((p_contextual - pi.marginal_mean).abs() < 1e-12);
    }
}
