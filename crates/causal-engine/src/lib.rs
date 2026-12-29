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
    if x.is_nan() {
        return f64::NAN;
    }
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

pub const SRM_MIN_N: usize = 20;
pub const PROMOTION_MIN_N: usize = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Pending,
    Passed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SrmCheck {
    pub chi_square: f64,
    pub p_value: f64,
    pub passed: bool,
    pub total_n: usize,
    pub min_n: usize,
    pub status: CheckStatus,
    pub is_alert: bool,
    pub observed: Vec<usize>,
    pub expected_ratios: Vec<f64>,
}

fn evaluated_status(passed: bool) -> CheckStatus {
    if passed {
        CheckStatus::Passed
    } else {
        CheckStatus::Failed
    }
}

/// Chi-square Sample Ratio Mismatch check (`df = k - 1`, fails when `p < 0.01`).
pub fn srm_chi_square(observed: &[usize], expected_ratios: &[f64]) -> SrmCheck {
    let total_n: usize = observed.iter().sum();
    let invalid_ratios = expected_ratios.iter().any(|r| !r.is_finite() || *r < 0.0);
    let ratio_sum: f64 = expected_ratios.iter().sum();
    if total_n < SRM_MIN_N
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
            total_n,
            min_n: SRM_MIN_N,
            status: CheckStatus::Pending,
            is_alert: false,
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
    }

    let mut chi2 = 0.0_f64;
    for (&obs, &r) in observed.iter().zip(expected_ratios.iter()) {
        let exp = (total_n as f64) * (r / ratio_sum);
        if exp > 0.0 {
            let diff = (obs as f64) - exp;
            chi2 += (diff * diff) / exp;
        } else if obs > 0 {
            return SrmCheck {
                chi_square: f64::MAX,
                p_value: 0.0,
                passed: false,
                total_n,
                min_n: SRM_MIN_N,
                status: CheckStatus::Failed,
                is_alert: true,
                observed: observed.to_vec(),
                expected_ratios: expected_ratios.to_vec(),
            };
        }
    }

    if !chi2.is_finite() || chi2 < 0.0 {
        let passed = !chi2.is_sign_positive();
        return SrmCheck {
            chi_square: if chi2.is_sign_positive() {
                f64::MAX
            } else {
                0.0
            },
            p_value: if chi2.is_sign_positive() { 0.0 } else { 1.0 },
            passed,
            total_n,
            min_n: SRM_MIN_N,
            status: evaluated_status(passed),
            is_alert: !passed,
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
    let passed = p_value >= 0.01;
    SrmCheck {
        chi_square: chi2,
        p_value,
        passed,
        total_n,
        min_n: SRM_MIN_N,
        status: evaluated_status(passed),
        is_alert: !passed,
        observed: observed.to_vec(),
        expected_ratios: expected_ratios.to_vec(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromotionDecision {
    pub allowed: bool,
    pub status: CheckStatus,
    pub total_n: usize,
    pub min_n: usize,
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
                status: CheckStatus::Pending,
                total_n: total,
                min_n: min_total_n,
                reason: format!("Below SRM enforcement threshold ({total}/{min_total_n})."),
                arm_srm,
                holdout_srm,
            };
        }
        if !arm_srm.passed {
            return PromotionDecision {
                allowed: false,
                status: CheckStatus::Failed,
                total_n: total,
                min_n: min_total_n,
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
                status: CheckStatus::Failed,
                total_n: total,
                min_n: min_total_n,
                reason: format!(
                    "Blocked promotion: holdout split SRM failed (p={:.4}, chi2={:.2}).",
                    holdout_srm.p_value, holdout_srm.chi_square
                ),
                arm_srm,
                holdout_srm,
            };
        }
        let evaluated = [&arm_srm, &holdout_srm]
            .iter()
            .all(|c| c.status == CheckStatus::Passed);
        PromotionDecision {
            allowed: true,
            status: if evaluated {
                CheckStatus::Passed
            } else {
                CheckStatus::Pending
            },
            total_n: total,
            min_n: min_total_n,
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

fn sanitize_unit_prob(p: f64) -> f64 {
    if p.is_finite() {
        p.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

pub fn sample_beta<R: Rng>(rng: &mut R, alpha: f64, beta: f64) -> f64 {
    if alpha.is_nan() || beta.is_nan() {
        return 0.5;
    }
    if !alpha.is_finite() || !beta.is_finite() {
        let a_pos_inf = alpha.is_infinite() && alpha.is_sign_positive();
        let b_pos_inf = beta.is_infinite() && beta.is_sign_positive();
        return match (a_pos_inf, b_pos_inf) {
            (true, true) => 0.5,
            (true, false) => 1.0,
            (false, true) => 0.0,
            (false, false) => {
                if alpha.is_infinite() && beta > 0.0 {
                    0.0
                } else if beta.is_infinite() && alpha > 0.0 {
                    1.0
                } else {
                    0.5
                }
            }
        };
    }
    let x = sample_gamma(rng, alpha.max(1e-3));
    let y = sample_gamma(rng, beta.max(1e-3));
    let s = x + y;
    if !s.is_finite() {
        let hx = 0.5 * x;
        let hy = 0.5 * y;
        let hs = hx + hy;
        if !hs.is_finite() || hs <= 0.0 {
            0.5
        } else {
            (hx / hs).clamp(0.0, 1.0)
        }
    } else if s <= 0.0 {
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
            holdout_prob: sanitize_unit_prob(holdout_prob),
            explore_floor: sanitize_unit_prob(explore_floor),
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
        let draws = 4000_usize;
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
        let holdout_prob = sanitize_unit_prob(self.holdout_prob);
        let explore_floor = sanitize_unit_prob(self.explore_floor);

        if rng.gen_range(0.0_f64..1.0_f64) < holdout_prob {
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

        let (chosen, is_explore) = if rng.gen_range(0.0_f64..1.0_f64) < explore_floor {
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
        let raw_propensity = explore_floor * unif_p + (1.0 - explore_floor) * p_ts;
        let propensity = if raw_propensity.is_finite() {
            raw_propensity.clamp(0.01, 1.0)
        } else {
            unif_p.clamp(0.01, 1.0)
        };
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

    // 2-fold cross-fitted empirical mean reward model q_hat(context, arm).
    let mut fold_aggs = [
        BTreeMap::<(&str, i64), (f64, usize)>::new(),
        BTreeMap::<(&str, i64), (f64, usize)>::new(),
    ];
    for (i, ev) in events.iter().enumerate() {
        if !ev.reward_cents.is_finite() {
            continue;
        }
        let train_fold = 1 - (i % 2);
        if let Some(agg) = fold_aggs.get_mut(train_fold) {
            let e = agg
                .entry((ev.context_id.as_str(), ev.arm_id))
                .or_insert((0.0, 0));
            e.0 += ev.reward_cents;
            e.1 += 1;
        }
    }
    let mut fold_means = [
        BTreeMap::<(&str, i64), f64>::new(),
        BTreeMap::<(&str, i64), f64>::new(),
    ];
    for (agg, means) in fold_aggs.into_iter().zip(fold_means.iter_mut()) {
        for (k, (sum, cnt)) in agg {
            if cnt > 0 {
                let mean = sum / cnt as f64;
                if mean.is_finite() {
                    means.insert(k, mean);
                }
            }
        }
    }

    // Precompute DR direct-method expectation per (fold, context_id) outside the event loop.
    let mut fold_dm_vals = [BTreeMap::<&str, f64>::new(), BTreeMap::<&str, f64>::new()];
    for (means, dm_map) in fold_means.iter().zip(fold_dm_vals.iter_mut()) {
        for (&(ctx, arm_id), &q_hat) in means {
            let term = sanitize_unit_prob(target_prob(ctx, arm_id)) * q_hat;
            if term.is_finite() {
                *dm_map.entry(ctx).or_insert(0.0) += term;
            }
        }
        for val in dm_map.values_mut() {
            if !val.is_finite() {
                *val = 0.0;
            }
        }
    }

    let mut w_sum = 0.0_f64;
    let mut w2_sum = 0.0_f64;
    let mut ips_sum = 0.0_f64;
    let mut dr_sum = 0.0_f64;

    for (i, ev) in events.iter().enumerate() {
        let pi = sanitize_unit_prob(target_prob(&ev.context_id, ev.arm_id));
        let w = if ev.propensity_score.is_finite() && ev.propensity_score > 0.0 {
            let p_log = ev.propensity_score.clamp(1e-3, 1.0);
            let raw_w = pi / p_log;
            if raw_w.is_finite() {
                raw_w.min(1000.0)
            } else {
                0.0
            }
        } else {
            0.0
        };
        let reward = if ev.reward_cents.is_finite() {
            ev.reward_cents
        } else {
            0.0
        };

        w_sum += w;
        w2_sum += w * w;
        let ips_term = w * reward;
        if ips_term.is_finite() {
            ips_sum += ips_term;
        }

        let fold = i % 2;
        let dm_val = fold_dm_vals
            .get(fold)
            .and_then(|m| m.get(ev.context_id.as_str()).copied())
            .unwrap_or(0.0);
        let q_obs = fold_means
            .get(fold)
            .and_then(|m| m.get(&(ev.context_id.as_str(), ev.arm_id)).copied())
            .unwrap_or(0.0);
        let dr_term = dm_val + w * (reward - q_obs);
        if dr_term.is_finite() {
            dr_sum += dr_term;
        }
    }

    let ips_raw = ips_sum / n as f64;
    let ips_cents = if ips_raw.is_finite() { ips_raw } else { 0.0 };
    let snips_raw = if w_sum.is_finite() && w_sum > 1e-9 {
        ips_sum / w_sum
    } else {
        0.0
    };
    let snips_cents = if snips_raw.is_finite() {
        snips_raw
    } else {
        0.0
    };
    let dr_raw = dr_sum / n as f64;
    let dr_aipw_cents = if dr_raw.is_finite() { dr_raw } else { 0.0 };
    let kish_raw = if w_sum.is_finite() && w2_sum.is_finite() && w2_sum > 1e-9 {
        (w_sum * w_sum) / w2_sum
    } else {
        0.0
    };
    let kish_ess = if kish_raw.is_finite() { kish_raw } else { 0.0 };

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
        assert_eq!(ok.arm_srm.total_n, 1000);
        assert!(!ok.arm_srm.is_alert);
        assert_eq!(ok.holdout_srm.total_n, 305);
        assert!(!ok.holdout_srm.is_alert);
        assert_eq!(ok.status, CheckStatus::Passed);
        assert_eq!((ok.total_n, ok.min_n), (1000, 30));
        assert_eq!(ok.arm_srm.status, CheckStatus::Passed);
        assert_eq!(ok.arm_srm.min_n, SRM_MIN_N);

        let gate = |arms: [usize; 2], tiers: [usize; 3]| {
            SrmPromotionGate::evaluate(
                &arms,
                &[0.3, 0.7],
                &tiers,
                &[1.0, 1.0, 1.0],
                PROMOTION_MIN_N,
            )
        };
        let warming = gate([9, 20], [3, 3, 3]);
        assert!(warming.allowed);
        assert_eq!(warming.status, CheckStatus::Pending);
        assert_eq!(warming.arm_srm.status, CheckStatus::Passed);
        let early_skew = gate([29, 0], [10, 10, 9]);
        assert!(early_skew.allowed);
        assert_eq!(early_skew.status, CheckStatus::Pending);
        assert_eq!(early_skew.arm_srm.status, CheckStatus::Failed);
        let tiers_pending = gate([9, 21], [3, 3, 3]);
        assert!(tiers_pending.allowed);
        assert_eq!(tiers_pending.status, CheckStatus::Pending);
        assert_eq!(tiers_pending.holdout_srm.status, CheckStatus::Pending);

        let arm_bad = SrmPromotionGate::evaluate(
            &[150, 850],
            &[0.3, 0.7],
            &[50, 50, 50],
            &[1.0, 1.0, 1.0],
            30,
        );
        assert!(!arm_bad.allowed);
        assert!(!arm_bad.arm_srm.passed);
        assert_eq!(arm_bad.arm_srm.total_n, 1000);
        assert!(arm_bad.arm_srm.is_alert);
        assert_eq!(arm_bad.status, CheckStatus::Failed);
        assert_eq!(arm_bad.arm_srm.status, CheckStatus::Failed);
        assert_eq!(arm_bad.holdout_srm.total_n, 150);
        assert!(!arm_bad.holdout_srm.is_alert);

        let holdout_bad = SrmPromotionGate::evaluate(
            &[300, 700],
            &[0.3, 0.7],
            &[220, 40, 40],
            &[1.0, 1.0, 1.0],
            30,
        );
        assert!(!holdout_bad.allowed);
        assert!(!holdout_bad.holdout_srm.passed);
        assert_eq!(holdout_bad.holdout_srm.total_n, 300);
        assert!(holdout_bad.holdout_srm.is_alert);
        assert_eq!(holdout_bad.status, CheckStatus::Failed);

        let warming = srm_chi_square(&[19, 0], &[0.5, 0.5]);
        assert!(warming.passed);
        assert_eq!(warming.total_n, 19);
        assert!(!warming.is_alert);

        let impossible = srm_chi_square(&[20, 0], &[0.0, 1.0]);
        assert!(!impossible.passed);
        assert_eq!(impossible.total_n, 20);
        assert!(impossible.is_alert);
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

    #[test]
    fn counterfactual_ope_preserves_explore_floor_propensity_weights() {
        let p_floor = 0.10 / 3.0;
        let events = [
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: p_floor,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: p_floor,
                reward_cents: 100.0,
            },
        ];
        let ope =
            evaluate_policy_counterfactual(&events, |_ctx, arm| if arm == 1 { 1.0 } else { 0.0 });
        assert!(
            (ope.ips_cents - 3000.0).abs() < 1e-6,
            "Expected unbiased explore-floor IPS=3000.0, got {}",
            ope.ips_cents
        );
        assert!((ope.snips_cents - 100.0).abs() < 1e-6);
        assert!((ope.dr_aipw_cents - 100.0).abs() < 1e-6);

        let extreme = [LoggedBanditEvent {
            context_id: "c1".to_string(),
            arm_id: 1,
            propensity_score: 1e-6,
            reward_cents: 1.0,
        }];
        let ope_cap =
            evaluate_policy_counterfactual(&extreme, |_ctx, arm| if arm == 1 { 1.0 } else { 0.0 });
        assert!(
            (ope_cap.ips_cents - 1000.0).abs() < 1e-6,
            "Expected weight cap 1000.0, got {}",
            ope_cap.ips_cents
        );
    }

    #[test]
    fn erfc_approx_propagates_nan_and_preserves_infinities() {
        assert!(erfc_approx(f64::NAN).is_nan());
        assert!(erfc_approx(-f64::NAN).is_nan());
        assert!(erfc_approx(f64::INFINITY).abs() < 1e-12);
        assert!((erfc_approx(f64::NEG_INFINITY) - 2.0).abs() < 1e-12);
        assert!((erfc_approx(0.0) - 1.0).abs() < 1e-6);
        assert!((erfc_approx(1.0) - 0.157_299_2).abs() < 1e-5);
        assert!((erfc_approx(-1.0) - 1.842_700_8).abs() < 1e-5);
    }

    #[test]
    fn contextual_bandit_engine_sanitizes_non_finite_probabilities() {
        let mut contexts = BTreeMap::new();
        contexts.insert(
            "ctx".to_string(),
            vec![
                BanditArmSpec {
                    arm_id: 300,
                    unit_reward_cents: 1100.0,
                    alpha: 2.0,
                    beta: 5.0,
                },
                BanditArmSpec {
                    arm_id: 600,
                    unit_reward_cents: 800.0,
                    alpha: 3.0,
                    beta: 4.0,
                },
            ],
        );

        let nan_engine =
            ContextualBanditEngine::new("v_nan", f64::NAN, f64::NAN, 400.0, contexts.clone());
        assert!(nan_engine.holdout_prob.is_finite());
        assert!(nan_engine.holdout_prob.abs() < 1e-12);
        assert!(nan_engine.explore_floor.is_finite());
        assert!(nan_engine.explore_floor.abs() < 1e-12);

        let inf_engine = ContextualBanditEngine::new(
            "v_inf",
            f64::INFINITY,
            f64::NEG_INFINITY,
            400.0,
            contexts.clone(),
        );
        assert!(inf_engine.holdout_prob.is_finite());
        assert!(inf_engine.holdout_prob.abs() < 1e-12);
        assert!(inf_engine.explore_floor.is_finite());
        assert!(inf_engine.explore_floor.abs() < 1e-12);

        let clamped_engine = ContextualBanditEngine::new("v_clamp", -0.5, 2.5, 400.0, contexts);
        assert!(clamped_engine.holdout_prob.abs() < 1e-12);
        assert!((clamped_engine.explore_floor - 1.0).abs() < 1e-12);

        let mut rng = StdRng::seed_from_u64(77);
        for _ in 0..20 {
            let decision = nan_engine.decide(&mut rng, "ctx");
            assert!(decision.is_some());
            if let Some(dec) = decision {
                assert!(dec.propensity_score.is_finite());
                assert!((0.01..=1.0).contains(&dec.propensity_score));
            }
        }
    }

    #[test]
    fn sample_beta_handles_non_finite_and_extreme_parameters() {
        let mut rng = StdRng::seed_from_u64(123);

        let pos_inf_alpha = sample_beta(&mut rng, f64::INFINITY, 1.0);
        assert!(
            (pos_inf_alpha - 1.0).abs() < 1e-12,
            "Expected Beta(+Inf, 1.0) == 1.0, got {pos_inf_alpha}"
        );

        let pos_inf_beta = sample_beta(&mut rng, 1.0, f64::INFINITY);
        assert!(
            pos_inf_beta.abs() < 1e-12,
            "Expected Beta(1.0, +Inf) == 0.0, got {pos_inf_beta}"
        );

        let both_pos_inf = sample_beta(&mut rng, f64::INFINITY, f64::INFINITY);
        assert!((both_pos_inf - 0.5).abs() < 1e-12);

        for (a, b) in [
            (f64::NAN, 1.0),
            (1.0, f64::NAN),
            (f64::NAN, f64::INFINITY),
            (f64::NEG_INFINITY, f64::NEG_INFINITY),
        ] {
            let s = sample_beta(&mut rng, a, b);
            assert!(s.is_finite() && (s - 0.5).abs() < 1e-12);
        }

        assert!(sample_beta(&mut rng, f64::NEG_INFINITY, 1.0).abs() < 1e-12);
        assert!((sample_beta(&mut rng, 1.0, f64::NEG_INFINITY) - 1.0).abs() < 1e-12);
        assert!((sample_beta(&mut rng, f64::INFINITY, f64::NEG_INFINITY) - 1.0).abs() < 1e-12);
        assert!(sample_beta(&mut rng, f64::NEG_INFINITY, f64::INFINITY).abs() < 1e-12);

        let huge_finite = sample_beta(&mut rng, 1.5e308, 0.5e308);
        assert!(huge_finite.is_finite());
        assert!((huge_finite - 0.75).abs() < 1e-6);
    }

    #[test]
    fn counterfactual_ope_guards_non_finite_inputs_and_precomputes_dm() {
        use std::cell::Cell;

        // (a) Non-finite / non-positive propensity scores must never inflate to max weight 1000.
        let bad_propensity = [
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: f64::NAN,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: f64::INFINITY,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: f64::NEG_INFINITY,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.0,
                reward_cents: 100.0,
            },
        ];
        let ope_bad_p = evaluate_policy_counterfactual(&bad_propensity, |_ctx, _arm| 1.0);
        assert!(ope_bad_p.ips_cents.is_finite() && ope_bad_p.ips_cents.abs() < 1e-12);
        assert!(ope_bad_p.snips_cents.is_finite() && ope_bad_p.snips_cents.abs() < 1e-12);
        assert!(ope_bad_p.dr_aipw_cents.is_finite());
        assert!((ope_bad_p.dr_aipw_cents - 100.0).abs() < 1e-6);
        assert!(ope_bad_p.kish_ess.is_finite() && ope_bad_p.kish_ess.abs() < 1e-12);

        // (b) Non-finite target_prob must sanitize to 0.0 rather than leaking NaN or max weight.
        let valid_events = [
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.5,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 2,
                propensity_score: 0.5,
                reward_cents: 200.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 3,
                propensity_score: 0.5,
                reward_cents: 300.0,
            },
        ];
        let ope_bad_pi = evaluate_policy_counterfactual(&valid_events, |_ctx, arm| match arm {
            1 => f64::NAN,
            2 => f64::INFINITY,
            _ => f64::NEG_INFINITY,
        });
        assert!(ope_bad_pi.ips_cents.is_finite() && ope_bad_pi.ips_cents.abs() < 1e-12);
        assert!(ope_bad_pi.snips_cents.is_finite() && ope_bad_pi.snips_cents.abs() < 1e-12);
        assert!(ope_bad_pi.dr_aipw_cents.is_finite() && ope_bad_pi.dr_aipw_cents.abs() < 1e-12);
        assert!(ope_bad_pi.kish_ess.is_finite() && ope_bad_pi.kish_ess.abs() < 1e-12);

        // (c) Non-finite reward_cents must not poison fold_means, IPS, SNIPS, or DR sums.
        let bad_rewards = [
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.5,
                reward_cents: 100.0,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.5,
                reward_cents: f64::NAN,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.5,
                reward_cents: f64::INFINITY,
            },
            LoggedBanditEvent {
                context_id: "c1".to_string(),
                arm_id: 1,
                propensity_score: 0.5,
                reward_cents: f64::NEG_INFINITY,
            },
        ];
        let ope_bad_r =
            evaluate_policy_counterfactual(
                &bad_rewards,
                |_ctx, arm| {
                    if arm == 1 {
                        1.0
                    } else {
                        0.0
                    }
                },
            );
        assert!(ope_bad_r.ips_cents.is_finite());
        assert!(ope_bad_r.snips_cents.is_finite());
        assert!(ope_bad_r.dr_aipw_cents.is_finite());
        assert!(ope_bad_r.kish_ess.is_finite());
        assert!((ope_bad_r.ips_cents - 50.0).abs() < 1e-6);

        // (d) Verify dm_val is precomputed per (fold, context_id) outside the event loop
        // and reproduces exact analytical IPS, SNIPS, and DR estimates.
        let mut multi_events = Vec::new();
        for _ in 0..6 {
            for (arm_id, reward_cents) in [
                (1, 100.0),
                (2, 200.0),
                (3, 300.0),
                (1, 100.0),
                (2, 200.0),
                (3, 300.0),
            ] {
                multi_events.push(LoggedBanditEvent {
                    context_id: "c1".to_string(),
                    arm_id,
                    propensity_score: 1.0 / 3.0,
                    reward_cents,
                });
            }
        }
        let target_calls = Cell::new(0_usize);
        let ope_multi = evaluate_policy_counterfactual(&multi_events, |_ctx, arm| {
            target_calls.set(target_calls.get() + 1);
            match arm {
                1 => 0.5,
                2 => 0.3,
                3 => 0.2,
                _ => 0.0,
            }
        });
        // 2 folds * 3 arms for dm_val precomputation + 36 event lookups = 42 calls
        // (vs 36 + 36 * 3 = 144 calls if dm_val were recomputed inside the event loop).
        assert_eq!(target_calls.get(), 42);
        assert!((ope_multi.ips_cents - 170.0).abs() < 1e-6);
        assert!((ope_multi.snips_cents - 170.0).abs() < 1e-6);
        assert!((ope_multi.dr_aipw_cents - 170.0).abs() < 1e-6);
    }
}
