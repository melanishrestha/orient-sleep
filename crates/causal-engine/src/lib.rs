//! Pure-Rust domain-agnostic causal inference, contextual profit bandit, and SRM promotion engine.

pub mod logistic;

pub use logistic::{
    compute_roc_auc, cross_validate_logistic, evaluate_predictions, logit, sigmoid,
    CalibrationMetrics, LogisticModel, SparseExample,
};

use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const PROPENSITY_SALT: u64 = 0xC05E_4E20_26CA_05A1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WilsonInterval {
    pub k: usize,
    pub n: usize,
    pub rate: f64,
    pub low: f64,
    pub high: f64,
}

/// 95% Wilson score confidence interval (well-behaved at k = 0 and k = n).
pub fn wilson_95(k: usize, n: usize) -> Option<WilsonInterval> {
    if n == 0 || k > n {
        return None;
    }
    let z = 1.95996398454_f64;
    let z2 = z * z;
    let nf = n as f64;
    let kf = k as f64;
    let p = (kf / nf).clamp(0.0, 1.0);
    let denom = nf + z2;
    let mid = (kf + z2 / 2.0) / denom;
    let half = z * (nf * p * (1.0 - p) + z2 / 4.0).max(0.0).sqrt() / denom;
    let low = (mid - half).clamp(0.0, p);
    let high = (mid + half).clamp(p, 1.0);
    Some(WilsonInterval {
        k,
        n,
        rate: p,
        low,
        high,
    })
}

/// Abramowitz & Stegun 7.1.26 complementary error function approximation (max error < 1.5e-7).
pub fn erfc_approx(x: f64) -> f64 {
    if !x.is_finite() {
        return if x.is_sign_positive() { 0.0 } else { 2.0 };
    }
    let z = x.abs();
    let t = 1.0 / (1.0 + 0.5 * z);
    let poly = t
        * (-z * z - 1.26551223
            + t * (1.00002368
                + t * (0.37409196
                    + t * (0.09678418
                        + t * (-0.18628806
                            + t * (0.27886807
                                + t * (-1.13520398
                                    + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
            .exp();
    if x >= 0.0 {
        poly.clamp(0.0, 2.0)
    } else {
        (2.0 - poly).clamp(0.0, 2.0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SrmCheck {
    pub chi_square: f64,
    pub p_value: f64,
    pub passed: bool,
    pub observed: Vec<usize>,
    pub expected_ratios: Vec<f64>,
}

/// Chi-square Sample Ratio Mismatch check (`df = k - 1`, fails when `p < 0.01`).
pub fn srm_chi_square(observed: &[usize], expected_ratios: &[f64]) -> SrmCheck {
    let total: usize = observed.iter().sum();
    let invalid_ratios = expected_ratios.iter().any(|r| !r.is_finite() || *r < 0.0);
    let ratio_sum: f64 = expected_ratios.iter().sum();
    if total < 20
        || observed.len() != expected_ratios.len()
        || observed.len() < 2
        || invalid_ratios
        || !ratio_sum.is_finite()
        || ratio_sum <= 0.0
    {
        return SrmCheck {
            chi_square: 0.0,
            p_value: 1.0,
            passed: true,
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
    }

    let mut chi2 = 0.0_f64;
    for (&obs, &r) in observed.iter().zip(expected_ratios.iter()) {
        let exp = (total as f64) * (r / ratio_sum);
        if exp > 0.0 {
            let diff = (obs as f64) - exp;
            chi2 += (diff * diff) / exp;
        } else if obs > 0 {
            return SrmCheck {
                chi_square: f64::MAX,
                p_value: 0.0,
                passed: false,
                observed: observed.to_vec(),
                expected_ratios: expected_ratios.to_vec(),
            };
        }
    }

    if !chi2.is_finite() || chi2 < 0.0 {
        return SrmCheck {
            chi_square: if chi2.is_sign_positive() {
                f64::MAX
            } else {
                0.0
            },
            p_value: if chi2.is_sign_positive() { 0.0 } else { 1.0 },
            passed: !chi2.is_sign_positive(),
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
    }

    let df = observed.len() - 1;
    let raw_p = match df {
        1 => erfc_approx((chi2 / 2.0).sqrt()),
        2 => (-chi2 / 2.0).exp(),
        _ => {
            let k = df as f64;
            let z = ((chi2 / k).cbrt() - (1.0 - 2.0 / (9.0 * k))) / (2.0 / (9.0 * k)).sqrt();
            0.5 * erfc_approx(z / std::f64::consts::SQRT_2)
        }
    };
    let p_value = if raw_p.is_finite() {
        raw_p.clamp(0.0, 1.0)
    } else {
        0.0
    };
    SrmCheck {
        chi_square: chi2,
        p_value,
        passed: p_value >= 0.01,
        observed: observed.to_vec(),
        expected_ratios: expected_ratios.to_vec(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromotionDecision {
    pub allowed: bool,
    pub reason: String,
    pub arm_srm: SrmCheck,
    pub holdout_srm: SrmCheck,
}

/// Hard SRM promotion gate: blocks automated policy promotion whenever arm or holdout
/// randomization fails chi-square SRM (`p < 0.01`) once sufficient sample size exists.
pub struct SrmPromotionGate;

impl SrmPromotionGate {
    pub fn evaluate(
        arm_counts: &[usize],
        arm_ratios: &[f64],
        holdout_counts: &[usize],
        holdout_ratios: &[f64],
        min_total_n: usize,
    ) -> PromotionDecision {
        let arm_srm = srm_chi_square(arm_counts, arm_ratios);
        let holdout_srm = srm_chi_square(holdout_counts, holdout_ratios);
        let total: usize = arm_counts.iter().sum();

        if total < min_total_n {
            return PromotionDecision {
                allowed: true,
                reason: format!("Below SRM enforcement threshold ({total}/{min_total_n})."),
                arm_srm,
                holdout_srm,
            };
        }
        if !arm_srm.passed {
            return PromotionDecision {
                allowed: false,
                reason: format!(
                    "Blocked promotion: arm split SRM failed (p={:.4}, chi2={:.2}).",
                    arm_srm.p_value, arm_srm.chi_square
                ),
                arm_srm,
                holdout_srm,
            };
        }
        if !holdout_srm.passed {
            return PromotionDecision {
                allowed: false,
                reason: format!(
                    "Blocked promotion: holdout split SRM failed (p={:.4}, chi2={:.2}).",
                    holdout_srm.p_value, holdout_srm.chi_square
                ),
                arm_srm,
                holdout_srm,
            };
        }
        PromotionDecision {
            allowed: true,
            reason: format!(
                "SRM healthy (arm p={:.3}, holdout p={:.3}).",
                arm_srm.p_value, holdout_srm.p_value
            ),
            arm_srm,
            holdout_srm,
        }
    }
}

/// Benjamini-Hochberg FDR adjustment mapping raw p-values to monotone q-values in `[0, 1]`.
pub fn benjamini_hochberg(p_values: &[f64]) -> Vec<f64> {
    let m = p_values.len();
    if m == 0 {
        return Vec::new();
    }
    let mut indexed: Vec<(usize, f64)> = p_values
        .iter()
        .enumerate()
        .map(|(i, &p)| {
            (
                i,
                if p.is_finite() {
                    p.clamp(0.0, 1.0)
                } else {
                    1.0
                },
            )
        })
        .collect();
    indexed.sort_by(|a, b| a.1.total_cmp(&b.1));

    let mut q_sorted = vec![1.0_f64; m];
    let mut running_min = 1.0_f64;
    for rank_rev in (0..m).rev() {
        let p = indexed.get(rank_rev).map(|x| x.1).unwrap_or(1.0);
        let q = (p * (m as f64) / ((rank_rev + 1) as f64)).clamp(0.0, 1.0);
        running_min = running_min.min(q);
        if let Some(slot) = q_sorted.get_mut(rank_rev) {
            *slot = running_min;
        }
    }

    let mut out = vec![1.0_f64; m];
    for (pos, &(orig_idx, _)) in indexed.iter().enumerate() {
        if let (Some(dst), Some(&val)) = (out.get_mut(orig_idx), q_sorted.get(pos)) {
            *dst = val;
        }
    }
    out
}

/// Marsaglia-Tsang Gamma(alpha, 1) sampler (pure std + rand).
pub fn sample_gamma<R: Rng>(rng: &mut R, alpha: f64) -> f64 {
    if !alpha.is_finite() || alpha <= 0.0 {
        return 1e-6;
    }
    if alpha < 1.0 {
        let u: f64 = rng.gen_range(1e-12_f64..1.0_f64);
        return sample_gamma(rng, alpha + 1.0) * u.powf(1.0 / alpha);
    }
    let d = alpha - 1.0 / 3.0;
    let c = 1.0 / (9.0 * d).sqrt();
    loop {
        let x = sample_standard_normal(rng);
        let v = 1.0 + c * x;
        if v <= 0.0 {
            continue;
        }
        let v3 = v * v * v;
        let u: f64 = rng.gen_range(1e-12_f64..1.0_f64);
        let x2 = x * x;
        if u < 1.0 - 0.0331 * (x2 * x2) {
            return d * v3;
        }
        if u.ln() < 0.5 * x2 + d * (1.0 - v3 + v3.ln()) {
            return d * v3;
        }
    }
}

pub fn sample_standard_normal<R: Rng>(rng: &mut R) -> f64 {
    let u1: f64 = rng.gen_range(1e-12_f64..1.0_f64);
    let u2: f64 = rng.gen_range(0.0_f64..1.0_f64);
    (-2.0 * u1.ln()).sqrt() * (std::f64::consts::TAU * u2).cos()
}

pub fn sample_beta<R: Rng>(rng: &mut R, alpha: f64, beta: f64) -> f64 {
    let x = sample_gamma(rng, alpha.max(1e-3));
    let y = sample_gamma(rng, beta.max(1e-3));
    let s = x + y;
    if !s.is_finite() || s <= 0.0 {
        0.5
    } else {
        (x / s).clamp(0.0, 1.0)
    }
}

/// Domain-agnostic arm specification for Cosene's contextual profit/reward bandit.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BanditArmSpec {
    pub arm_id: i64,
    pub unit_reward_cents: f64,
    pub alpha: f64,
    pub beta: f64,
}

impl BanditArmSpec {
    pub fn mean(&self) -> f64 {
        let denom = self.alpha + self.beta;
        if !denom.is_finite() || denom <= 0.0 {
            0.0
        } else {
            (self.alpha / denom).clamp(0.0, 1.0)
        }
    }

    pub fn expected_value(&self) -> f64 {
        self.mean() * self.unit_reward_cents
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineDecision {
    pub channel: String,
    pub context_id: String,
    pub arm_id: i64,
    pub propensity_score: f64,
    pub is_exploration: bool,
    pub policy_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineObservation {
    pub context_id: String,
    pub arm_id: i64,
    pub converted: bool,
}

/// Portable contextual Thompson-Sampling profit bandit with fixed random holdout + explore floor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextualBanditEngine {
    pub policy_version: String,
    pub holdout_prob: f64,
    pub explore_floor: f64,
    pub min_reward_cents: f64,
    pub contexts: BTreeMap<String, Vec<BanditArmSpec>>,
    #[serde(skip)]
    win_probs_cache: BTreeMap<String, BTreeMap<i64, f64>>,
}

impl ContextualBanditEngine {
    pub fn new(
        policy_version: impl Into<String>,
        holdout_prob: f64,
        explore_floor: f64,
        min_reward_cents: f64,
        contexts: BTreeMap<String, Vec<BanditArmSpec>>,
    ) -> Self {
        let mut engine = Self {
            policy_version: policy_version.into(),
            holdout_prob: holdout_prob.clamp(0.0, 1.0),
            explore_floor: explore_floor.clamp(0.0, 1.0),
            min_reward_cents,
            contexts,
            win_probs_cache: BTreeMap::new(),
        };
        engine.rebuild_win_probs_cache();
        engine
    }

    fn compute_win_probs_for_arms(&self, arms: &[BanditArmSpec]) -> BTreeMap<i64, f64> {
        let mut out = BTreeMap::new();
        let eligible: Vec<&BanditArmSpec> = arms
            .iter()
            .filter(|a| {
                a.unit_reward_cents >= self.min_reward_cents && a.unit_reward_cents.is_finite()
            })
            .collect();
        if eligible.is_empty() {
            return out;
        }
        let mut seed = PROPENSITY_SALT;
        for arm in &eligible {
            seed ^= (arm.arm_id as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            seed ^= arm.alpha.to_bits().rotate_left(13);
            seed ^= arm.beta.to_bits().rotate_right(7);
        }
        let mut mc = StdRng::seed_from_u64(seed);
        let draws = 400_usize;
        let mut wins = vec![0_usize; eligible.len()];
        for _ in 0..draws {
            let mut best_i = 0;
            let mut best_ev = f64::NEG_INFINITY;
            for (i, arm) in eligible.iter().enumerate() {
                let ev = sample_beta(&mut mc, arm.alpha, arm.beta) * arm.unit_reward_cents;
                if ev > best_ev {
                    best_ev = ev;
                    best_i = i;
                }
            }
            if let Some(w) = wins.get_mut(best_i) {
                *w += 1;
            }
        }
        for (i, arm) in eligible.iter().enumerate() {
            let w = wins.get(i).copied().unwrap_or(0);
            out.insert(arm.arm_id, w as f64 / draws as f64);
        }
        out
    }

    pub fn rebuild_win_probs_cache(&mut self) {
        let mut cache = BTreeMap::new();
        for (ctx, arms) in &self.contexts {
            cache.insert(ctx.clone(), self.compute_win_probs_for_arms(arms));
        }
        self.win_probs_cache = cache;
    }

    pub fn win_probabilities(&self, context_id: &str) -> BTreeMap<i64, f64> {
        if let Some(cached) = self.win_probs_cache.get(context_id) {
            return cached.clone();
        }
        let Some(arms) = self.contexts.get(context_id) else {
            return BTreeMap::new();
        };
        self.compute_win_probs_for_arms(arms)
    }

    pub fn decide<R: Rng>(&self, rng: &mut R, context_id: &str) -> Option<EngineDecision> {
        let arms = self.contexts.get(context_id)?;
        let eligible: Vec<&BanditArmSpec> = arms
            .iter()
            .filter(|a| {
                a.unit_reward_cents >= self.min_reward_cents && a.unit_reward_cents.is_finite()
            })
            .collect();
        if eligible.is_empty() {
            return None;
        }
        let k = eligible.len();
        let unif_p = 1.0 / (k as f64);

        if rng.gen_range(0.0_f64..1.0_f64) < self.holdout_prob {
            let idx = rng.gen_range(0..k);
            let chosen = eligible.get(idx)?;
            return Some(EngineDecision {
                channel: "random_holdout".to_string(),
                context_id: context_id.to_string(),
                arm_id: chosen.arm_id,
                propensity_score: unif_p,
                is_exploration: true,
                policy_version: self.policy_version.clone(),
            });
        }

        let (chosen, is_explore) = if rng.gen_range(0.0_f64..1.0_f64) < self.explore_floor {
            let idx = rng.gen_range(0..k);
            (*eligible.get(idx)?, true)
        } else {
            let mut best = *eligible.first()?;
            let mut best_ev = f64::NEG_INFINITY;
            for &arm in &eligible {
                let ev = sample_beta(rng, arm.alpha, arm.beta) * arm.unit_reward_cents;
                if ev > best_ev {
                    best_ev = ev;
                    best = arm;
                }
            }
            (best, false)
        };
        let p_ts = if let Some(cached) = self.win_probs_cache.get(context_id) {
            cached.get(&chosen.arm_id).copied().unwrap_or(unif_p)
        } else {
            self.compute_win_probs_for_arms(arms)
                .get(&chosen.arm_id)
                .copied()
                .unwrap_or(unif_p)
        };
        let propensity =
            (self.explore_floor * unif_p + (1.0 - self.explore_floor) * p_ts).clamp(0.01, 1.0);
        Some(EngineDecision {
            channel: "bandit".to_string(),
            context_id: context_id.to_string(),
            arm_id: chosen.arm_id,
            propensity_score: propensity,
            is_exploration: is_explore,
            policy_version: self.policy_version.clone(),
        })
    }

    /// Posterior Beta-Binomial update from mature observations (immutable prior base preserved).
    pub fn refit_from_prior(
        &self,
        observations: &[EngineObservation],
        new_version: impl Into<String>,
    ) -> Self {
        let mut next = self.clone();
        next.policy_version = new_version.into();
        for obs in observations {
            if let Some(arms) = next.contexts.get_mut(&obs.context_id) {
                for arm in arms.iter_mut() {
                    if arm.arm_id == obs.arm_id {
                        if obs.converted {
                            arm.alpha += 1.0;
                        } else {
                            arm.beta += 1.0;
                        }
                    }
                }
            }
        }
        next.rebuild_win_probs_cache();
        next
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoggedBanditEvent {
    pub context_id: String,
    pub arm_id: i64,
    pub propensity_score: f64,
    pub reward_cents: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OffPolicySummary {
    pub ips_cents: f64,
    pub snips_cents: f64,
    pub dr_aipw_cents: f64,
    pub kish_ess: f64,
    pub n: usize,
}

/// Generic 2-fold cross-fitted IPS, SNIPS, and Doubly Robust (AIPW) policy value estimator.
pub fn evaluate_policy_counterfactual<F>(
    events: &[LoggedBanditEvent],
    target_prob: F,
) -> OffPolicySummary
where
    F: Fn(&str, i64) -> f64,
{
    let n = events.len();
    if n == 0 {
        return OffPolicySummary {
            ips_cents: 0.0,
            snips_cents: 0.0,
            dr_aipw_cents: 0.0,
            kish_ess: 0.0,
            n: 0,
        };
    }

    // Collect distinct arms per context for DR direct-method expectation.
    let mut context_arms: BTreeMap<&str, Vec<i64>> = BTreeMap::new();
    for ev in events {
        let list = context_arms.entry(ev.context_id.as_str()).or_default();
        if !list.contains(&ev.arm_id) {
            list.push(ev.arm_id);
        }
    }

    // 2-fold cross-fitted empirical mean reward model q_hat(context, arm).
    let mut fold_means = [
        BTreeMap::<(&str, i64), f64>::new(),
        BTreeMap::<(&str, i64), f64>::new(),
    ];
    for (fold, means) in fold_means.iter_mut().enumerate() {
        let mut agg: BTreeMap<(&str, i64), (f64, usize)> = BTreeMap::new();
        for (i, ev) in events.iter().enumerate() {
            if i % 2 != fold {
                let e = agg
                    .entry((ev.context_id.as_str(), ev.arm_id))
                    .or_insert((0.0, 0));
                e.0 += ev.reward_cents;
                e.1 += 1;
            }
        }
        for (k, (sum, cnt)) in agg {
            if cnt > 0 {
                means.insert(k, sum / cnt as f64);
            }
        }
    }

    let mut w_sum = 0.0_f64;
    let mut w2_sum = 0.0_f64;
    let mut ips_sum = 0.0_f64;
    let mut dr_sum = 0.0_f64;

    for (i, ev) in events.iter().enumerate() {
        let p_log = ev.propensity_score.clamp(0.05, 1.0);
        let pi = target_prob(&ev.context_id, ev.arm_id).clamp(0.0, 1.0);
        let w = (pi / p_log).min(20.0);
        w_sum += w;
        w2_sum += w * w;
        ips_sum += w * ev.reward_cents;

        let dm = fold_means.get(i % 2);
        let mut dm_val = 0.0_f64;
        if let Some(arms) = context_arms.get(ev.context_id.as_str()) {
            for &a in arms {
                let q_hat = dm
                    .and_then(|m| m.get(&(ev.context_id.as_str(), a)).copied())
                    .unwrap_or(0.0);
                dm_val += target_prob(&ev.context_id, a).clamp(0.0, 1.0) * q_hat;
            }
        }
        let q_obs = dm
            .and_then(|m| m.get(&(ev.context_id.as_str(), ev.arm_id)).copied())
            .unwrap_or(0.0);
        dr_sum += dm_val + w * (ev.reward_cents - q_obs);
    }

    let ips_cents = ips_sum / n as f64;
    let snips_cents = if w_sum > 1e-9 { ips_sum / w_sum } else { 0.0 };
    let dr_aipw_cents = dr_sum / n as f64;
    let kish_ess = if w2_sum > 1e-9 {
        (w_sum * w_sum) / w2_sum
    } else {
        0.0
    };

    OffPolicySummary {
        ips_cents,
        snips_cents,
        dr_aipw_cents,
        kish_ess,
        n,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logistic_trainer_separates_signal_and_passes_kkt_optimality() {
        let mut rng = StdRng::seed_from_u64(42);
        let mut examples = Vec::new();
        for _ in 0..800 {
            let high_intent = rng.gen_bool(0.35);
            let price_sens = rng.gen_bool(0.4);
            let mut feats = vec![if high_intent { 0 } else { 1 }];
            if price_sens {
                feats.push(2);
            }
            let z =
                -1.8 + if high_intent { 2.1 } else { 0.0 } + if price_sens { -0.7 } else { 0.0 };
            let label = rng.gen_bool(sigmoid(z));
            examples.push(SparseExample {
                features: feats,
                label,
                weight: 1.0,
            });
        }

        let lambda = 1.5;
        let model = LogisticModel::train(4, &examples, lambda, 120);
        // Check L2-penalized gradient stationarity (K.K.T. optimality condition)
        let mut grad_int = 0.0;
        let mut grad_f0 = lambda * model.weights[0];
        for ex in &examples {
            let p = model.predict_proba(&ex.features);
            let y = if ex.label { 1.0 } else { 0.0 };
            grad_int += p - y;
            if ex.features.contains(&0) {
                grad_f0 += p - y;
            }
        }
        assert!(
            grad_int.abs() < 1e-2,
            "Intercept gradient too large: {grad_int}"
        );
        assert!(
            grad_f0.abs() < 1e-2,
            "Feature 0 gradient too large: {grad_f0}"
        );
        assert!(
            model.weights[0] > model.weights[1],
            "High-intent weight must beat low-intent"
        );

        let cv = cross_validate_logistic(4, &examples, lambda, 5);
        assert!(
            cv.roc_auc > 0.70,
            "Expected CV ROC-AUC > 0.70, got {}",
            cv.roc_auc
        );
        assert!(
            cv.ece < 0.08,
            "Expected tight calibration ECE < 0.08, got {}",
            cv.ece
        );
        assert!(
            cv.brier_skill_score > 0.05,
            "Model must beat naive base-rate Brier"
        );
    }

    #[test]
    fn srm_promotion_gate_blocks_skew_and_allows_healthy_splits() {
        let ok = SrmPromotionGate::evaluate(
            &[305, 695],
            &[0.3, 0.7],
            &[102, 98, 105],
            &[1.0, 1.0, 1.0],
            30,
        );
        assert!(ok.allowed);

        let arm_bad = SrmPromotionGate::evaluate(
            &[150, 850],
            &[0.3, 0.7],
            &[50, 50, 50],
            &[1.0, 1.0, 1.0],
            30,
        );
        assert!(!arm_bad.allowed);
        assert!(!arm_bad.arm_srm.passed);

        let holdout_bad = SrmPromotionGate::evaluate(
            &[300, 700],
            &[0.3, 0.7],
            &[220, 40, 40],
            &[1.0, 1.0, 1.0],
            30,
        );
        assert!(!holdout_bad.allowed);
        assert!(!holdout_bad.holdout_srm.passed);
    }

    #[test]
    fn contextual_bandit_engine_respects_floor_and_beats_random_in_replay() {
        let mut contexts = BTreeMap::new();
        // Context A converts best on high-margin arm 1 (reward 1100); Context B needs arm 3 (reward 400).
        for ctx in ["sure_thing", "price_sensitive"] {
            contexts.insert(
                ctx.to_string(),
                vec![
                    BanditArmSpec {
                        arm_id: 300,
                        unit_reward_cents: 1100.0,
                        alpha: 0.8,
                        beta: 7.2,
                    },
                    BanditArmSpec {
                        arm_id: 600,
                        unit_reward_cents: 800.0,
                        alpha: 1.1,
                        beta: 6.9,
                    },
                    BanditArmSpec {
                        arm_id: 1000,
                        unit_reward_cents: 400.0,
                        alpha: 2.2,
                        beta: 5.8,
                    },
                    // Below margin floor -> must NEVER be selected
                    BanditArmSpec {
                        arm_id: 1500,
                        unit_reward_cents: -100.0,
                        alpha: 50.0,
                        beta: 1.0,
                    },
                ],
            );
        }
        let prior = ContextualBanditEngine::new("v0", 0.30, 0.10, 400.0, contexts);
        let true_rate = |ctx: &str, arm: i64| -> f64 {
            match (ctx, arm) {
                ("sure_thing", 300) => 0.42,
                ("sure_thing", 600) => 0.45,
                ("sure_thing", 1000) => 0.48,
                ("price_sensitive", 300) => 0.04,
                ("price_sensitive", 600) => 0.12,
                ("price_sensitive", 1000) => 0.38,
                _ => 0.0,
            }
        };

        let mut rng = StdRng::seed_from_u64(999);
        let mut obs = Vec::new();
        for _ in 0..1200 {
            let ctx = if rng.gen_bool(0.5) {
                "sure_thing"
            } else {
                "price_sensitive"
            };
            let dec = prior.decide(&mut rng, ctx).expect("eligible arms exist");
            assert_ne!(dec.arm_id, 1500, "Floor-violating arm must never be chosen");
            let conv = rng.gen_bool(true_rate(ctx, dec.arm_id));
            obs.push(EngineObservation {
                context_id: ctx.to_string(),
                arm_id: dec.arm_id,
                converted: conv,
            });
        }
        let trained = prior.refit_from_prior(&obs, "v1");
        let mut bandit_profit = 0.0;
        let mut random_profit = 0.0;
        let mut b_n = 0.0;
        let mut r_n = 0.0;
        let mut logged = Vec::new();
        for _ in 0..2000 {
            let ctx = if rng.gen_bool(0.5) {
                "sure_thing"
            } else {
                "price_sensitive"
            };
            let dec = trained.decide(&mut rng, ctx).expect("eligible arms exist");
            let conv = rng.gen_bool(true_rate(ctx, dec.arm_id));
            let margin = (2500 - 1100 - dec.arm_id) as f64;
            let reward = if conv { margin } else { 0.0 };
            if dec.channel == "bandit" {
                bandit_profit += reward;
                b_n += 1.0;
            } else {
                random_profit += reward;
                r_n += 1.0;
            }
            logged.push(LoggedBanditEvent {
                context_id: ctx.to_string(),
                arm_id: dec.arm_id,
                propensity_score: dec.propensity_score,
                reward_cents: reward,
            });
        }
        assert!(
            bandit_profit / b_n > random_profit / r_n + 20.0,
            "Trained bandit must beat uniform random: bandit={:.1} vs random={:.1}",
            bandit_profit / b_n,
            random_profit / r_n
        );
        let ope = evaluate_policy_counterfactual(&logged, |ctx, arm| {
            if (ctx == "sure_thing" && arm == 300) || (ctx == "price_sensitive" && arm == 1000) {
                1.0
            } else {
                0.0
            }
        });
        assert!(
            ope.dr_aipw_cents > random_profit / r_n,
            "Oracle AIPW must exceed random baseline"
        );
        assert!(ope.kish_ess > 100.0);
    }

    #[test]
    fn bh_fdr_is_monotone_and_bounded() {
        let qs = benjamini_hochberg(&[0.001, 0.02, 0.50, 0.01, f64::NAN]);
        assert_eq!(qs.len(), 5);
        for &q in &qs {
            assert!((0.0..=1.0).contains(&q));
        }
        assert!(qs[0] <= qs[3] && qs[3] <= qs[1] && qs[1] <= qs[2]);
    }
}
