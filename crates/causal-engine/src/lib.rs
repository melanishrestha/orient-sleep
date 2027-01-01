//! Pure-Rust domain-agnostic causal inference, contextual profit bandit, and SRM promotion engine.

pub mod heavy_ranker;
pub mod logistic;
pub mod media;
pub mod sequential;

pub use heavy_ranker::{
    binary_entropy_bits, freshness_multiplier, rank_probes_by_info_gain, rank_probes_by_voi,
    ActionProbs, ActionWeights, HeavyRankerScorer, ProbeCandidate, ProbeOptionDist, ProbeRanking,
    RankedScore, UncertaintyRankedScore, VoiProbeCandidate, VoiProbeRanking,
};
pub use logistic::{
    cholesky_solve_in_place, compute_roc_auc, cross_validate_logistic, evaluate_predictions, logit,
    sigmoid, CalibratedLogisticModel, CalibrationMetrics, LaplaceLogisticModel, LogisticModel,
    PredictiveInterval, SparseExample, AUTO_CALIBRATED_LAMBDA_GRID,
};
pub use media::{
    evaluate_media_intelligence, FatigueStatus, MediaAction, MediaChannelInput, MediaChannelScore,
    MediaIntelligenceReport,
};
pub use sequential::{
    anytime_confidence_sequence, evaluate_policy_cadr, ln_gamma, sequential_srm_evalue,
    CadrSummary, ConfidenceSequence, SequentialSrm,
};

use rand::Rng;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::sync::OnceLock;

/// Indices `0..n` in stable sorted order. The standard sort compiles to about 3 KB per call site;
/// sharing this one keeps the WASM binary inside its size budget.
pub fn stable_order(n: usize, cmp: &dyn Fn(usize, usize) -> Ordering) -> Vec<usize> {
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| cmp(a, b));
    order
}

/// Drop-in for `Vec::sort_by` built on [`stable_order`].
pub fn stable_sort<T>(items: &mut Vec<T>, cmp: &dyn Fn(&T, &T) -> Ordering) {
    let order = stable_order(items.len(), &|a, b| cmp(&items[a], &items[b]));
    let mut slots: Vec<Option<T>> = items.drain(..).map(Some).collect();
    items.extend(order.into_iter().filter_map(|i| slots[i].take()));
}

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

    if chi2 <= 0.0 {
        return SrmCheck {
            chi_square: 0.0,
            p_value: 1.0,
            passed: true,
            total_n,
            min_n: SRM_MIN_N,
            status: CheckStatus::Passed,
            is_alert: false,
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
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
    stable_sort(&mut indexed, &|a, b| a.1.total_cmp(&b.1));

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

const GL32_N: usize = 32;

fn gauss_legendre_32() -> &'static [(f64, f64); GL32_N] {
    static NODES: OnceLock<[(f64, f64); GL32_N]> = OnceLock::new();
    NODES.get_or_init(|| {
        let mut out = [(0.0_f64, 0.0_f64); GL32_N];
        let half = GL32_N / 2;
        let nf = GL32_N as f64;
        for i in 0..half {
            let mut z = (std::f64::consts::PI * ((i as f64) + 0.75) / (nf + 0.5)).cos();
            let mut pp = 1.0_f64;
            for _ in 0..16 {
                let mut p1 = 1.0_f64;
                let mut p2 = 0.0_f64;
                for j in 1..=GL32_N {
                    let jf = j as f64;
                    let p3 = p2;
                    p2 = p1;
                    p1 = ((2.0 * jf - 1.0) * z * p2 - (jf - 1.0) * p3) / jf;
                }
                pp = nf * (z * p1 - p2) / (z * z - 1.0);
                let dz = p1 / pp;
                z -= dz;
                if dz.abs() <= 1e-15 {
                    break;
                }
            }
            let w_unit = 1.0 / ((1.0 - z * z) * pp * pp);
            let x_lo = 0.5 * (1.0 - z);
            let x_hi = 0.5 * (1.0 + z);
            if let Some(slot) = out.get_mut(i) {
                *slot = (x_lo, w_unit);
            }
            if let Some(slot) = out.get_mut(GL32_N - 1 - i) {
                *slot = (x_hi, w_unit);
            }
        }
        out
    })
}

fn betacf(a: f64, b: f64, x: f64) -> f64 {
    const MAX_ITERS: u32 = 200;
    const FPMIN: f64 = 1e-300;
    const EPS: f64 = 3e-15;

    let qab = a + b;
    let qap = a + 1.0;
    let qam = a - 1.0;
    let mut c = 1.0_f64;
    let mut d = 1.0 - qab * x / qap;
    if d.abs() < FPMIN {
        d = FPMIN;
    }
    d = 1.0 / d;
    let mut h = d;

    for m in 1..=MAX_ITERS {
        let mf = f64::from(m);
        let m2 = 2.0 * mf;

        let aa_even = mf * (b - mf) * x / ((qam + m2) * (a + m2));
        d = 1.0 + aa_even * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa_even / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        h *= d * c;

        let aa_odd = -(a + mf) * (qab + mf) * x / ((a + m2) * (qap + m2));
        d = 1.0 + aa_odd * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa_odd / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;

        if !h.is_finite() || (del - 1.0).abs() <= EPS {
            break;
        }
    }
    h
}

/// Regularized incomplete beta function `I_x(a, b)` via Lentz continued fraction.
pub fn regularized_incomplete_beta(x: f64, a: f64, b: f64) -> f64 {
    if !x.is_finite() || !a.is_finite() || !b.is_finite() || a <= 0.0 || b <= 0.0 {
        return 0.0;
    }
    if x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    let ln_bt = ln_gamma(a + b) - ln_gamma(a) - ln_gamma(b) + a * x.ln() + b * (-x).ln_1p();
    let bt = ln_bt.exp();
    let split = (a + 1.0) / (a + b + 2.0);
    if !bt.is_finite() || bt <= 0.0 {
        return if x < split { 0.0 } else { 1.0 };
    }
    if x < split {
        let val = bt * betacf(a, b, x) / a;
        if val.is_finite() {
            val.clamp(0.0, 1.0)
        } else {
            0.0
        }
    } else {
        let val = 1.0 - bt * betacf(b, a, 1.0 - x) / b;
        if val.is_finite() {
            val.clamp(0.0, 1.0)
        } else {
            1.0
        }
    }
}

#[derive(Clone, Copy)]
struct ActiveArm {
    orig_idx: usize,
    alpha: f64,
    beta: f64,
    reward: f64,
    ln_beta: f64,
}

impl ActiveArm {
    fn mean(&self) -> f64 {
        let sum = self.alpha + self.beta;
        if sum.is_finite() && sum > 0.0 {
            (self.alpha / sum).clamp(0.0, 1.0)
        } else {
            let ha = 0.5 * self.alpha;
            let hb = 0.5 * self.beta;
            let hs = ha + hb;
            if hs.is_finite() && hs > 0.0 {
                (ha / hs).clamp(0.0, 1.0)
            } else {
                0.5
            }
        }
    }
}

fn needs_power_sub(param: f64) -> bool {
    param < 1.0 || (param < 2.0 && (param - param.round()).abs() > 1e-12)
}

fn arm_cdf(arm: &ActiveArm, y: f64) -> f64 {
    if y <= 0.0 {
        return 0.0;
    }
    if y >= 1.0 {
        return 1.0;
    }
    if !arm.ln_beta.is_finite() {
        let m = arm.mean();
        return if y > m {
            1.0
        } else if y < m {
            0.0
        } else {
            0.5
        };
    }
    regularized_incomplete_beta(y, arm.alpha, arm.beta)
}

fn cdf_product_others(active: &[ActiveArm], self_pos: usize, self_reward: f64, x: f64) -> f64 {
    let mut prod = 1.0_f64;
    for (j_pos, other) in active.iter().enumerate() {
        if j_pos == self_pos {
            continue;
        }
        let y = (self_reward / other.reward) * x;
        if y >= 1.0 {
            continue;
        }
        if y <= 0.0 {
            return 0.0;
        }
        prod *= arm_cdf(other, y);
        if prod <= 0.0 {
            return 0.0;
        }
    }
    prod
}

fn integrate_active_arm(
    active: &[ActiveArm],
    arm_index: usize,
    nodes: &[(f64, f64); GL32_N],
) -> f64 {
    let Some(arm) = active.get(arm_index) else {
        return 0.0;
    };
    let mu_i = arm.mean();
    if !arm.ln_beta.is_finite() {
        return cdf_product_others(active, arm_index, arm.reward, mu_i);
    }

    let ab = arm.alpha + arm.beta;
    let sigma_i = if ab.is_finite() && ab > 0.0 {
        ((mu_i * (1.0 - mu_i)) / (ab + 1.0)).max(0.0).sqrt()
    } else {
        0.0
    };

    let lo = if arm.alpha <= 1.0 {
        0.0
    } else {
        let mut span = 12.0 * sigma_i;
        let mut cur = (mu_i - span).max(0.0);
        let mut last_cur = -1.0;
        let mut last_beta = 0.0;
        for _ in 0..10 {
            if cur <= 0.0 {
                break;
            }
            let b = if (cur - last_cur).abs() < 1e-14 {
                last_beta
            } else {
                let res = regularized_incomplete_beta(cur, arm.alpha, arm.beta);
                last_cur = cur;
                last_beta = res;
                res
            };
            if b <= 1e-12 {
                break;
            }
            span *= 2.0;
            cur = (mu_i - span).max(0.0);
        }
        let final_beta = if (cur - last_cur).abs() < 1e-14 {
            last_beta
        } else {
            regularized_incomplete_beta(cur, arm.alpha, arm.beta)
        };
        if cur > 0.0 && final_beta > 1e-12 {
            0.0
        } else {
            cur
        }
    };

    let hi = if arm.beta <= 1.0 {
        1.0
    } else {
        let mut span = 12.0 * sigma_i;
        let mut cur = (mu_i + span).min(1.0);
        let mut last_cur = -1.0;
        let mut last_tail = 0.0;
        for _ in 0..10 {
            let tail = if (cur - last_cur).abs() < 1e-14 {
                last_tail
            } else {
                let res = 1.0 - regularized_incomplete_beta(cur, arm.alpha, arm.beta);
                last_cur = cur;
                last_tail = res;
                res
            };
            if cur >= 1.0 || tail <= 1e-12 {
                break;
            }
            span *= 2.0;
            cur = (mu_i + span).min(1.0);
        }
        let final_tail = if (cur - last_cur).abs() < 1e-14 {
            last_tail
        } else {
            1.0 - regularized_incomplete_beta(cur, arm.alpha, arm.beta)
        };
        if cur < 1.0 && final_tail > 1e-12 {
            1.0
        } else {
            cur
        }
    };

    if hi - lo <= 1e-14 {
        return cdf_product_others(active, arm_index, arm.reward, mu_i);
    }

    let mut breaks = Vec::with_capacity(active.len() + 4);
    breaks.push(lo);
    breaks.push(hi);
    for (j_pos, other) in active.iter().enumerate() {
        if j_pos == arm_index {
            continue;
        }
        if other.reward < arm.reward {
            let kink = other.reward / arm.reward;
            if kink > lo + 1e-14 && kink < hi - 1e-14 {
                breaks.push(kink);
            }
        }
        if !other.ln_beta.is_finite() {
            let jump = other.mean() * (other.reward / arm.reward);
            if jump > lo + 1e-14 && jump < hi - 1e-14 {
                breaks.push(jump);
            }
        }
    }
    let left_core = mu_i - 12.0 * sigma_i;
    if left_core > lo + 1e-12 && left_core < hi - 1e-12 {
        breaks.push(left_core);
    }
    let right_core = mu_i + 12.0 * sigma_i;
    if right_core > lo + 1e-12 && right_core < hi - 1e-12 {
        breaks.push(right_core);
    }
    if lo <= 0.0 && hi >= 1.0 && (needs_power_sub(arm.alpha) || needs_power_sub(arm.beta)) {
        breaks.push(0.5);
    }
    stable_sort(&mut breaks, &f64::total_cmp);

    let mut unique_breaks: Vec<f64> = Vec::with_capacity(breaks.len());
    for pt in breaks {
        let keep = unique_breaks
            .last()
            .is_none_or(|&prev| (pt - prev).abs() > 1e-12);
        if keep {
            unique_breaks.push(pt);
        }
    }

    let mut total = 0.0_f64;
    for pair in unique_breaks.windows(2) {
        let (Some(&seg_a), Some(&seg_b)) = (pair.first(), pair.get(1)) else {
            continue;
        };
        if seg_b <= seg_a {
            continue;
        }
        let sub_left = seg_a <= 0.0 && needs_power_sub(arm.alpha);
        let sub_right = seg_b >= 1.0 && !sub_left && needs_power_sub(arm.beta);
        let mut seg_sum = 0.0_f64;

        if sub_left {
            let p = (3.0 / arm.alpha).clamp(1.0, 16.0);
            let t_max = seg_b.powf(1.0 / p);
            let ln_p = p.ln();
            let pow_t = p * arm.alpha - 1.0;
            for &(u, w) in nodes {
                let t = u * t_max;
                let x = t.powf(p);
                if x <= 0.0 || x >= 1.0 {
                    continue;
                }
                let b_term = (arm.beta - 1.0) * (-x).ln_1p();
                let ln_val = ln_p + pow_t * t.ln() + b_term - arm.ln_beta;
                let val = ln_val.exp();
                if val.is_finite() && val > 0.0 {
                    let others = cdf_product_others(active, arm_index, arm.reward, x);
                    seg_sum += w * t_max * val * others;
                }
            }
        } else if sub_right {
            let q = (3.0 / arm.beta).clamp(1.0, 16.0);
            let s_max = (1.0 - seg_a).powf(1.0 / q);
            let ln_q = q.ln();
            let pow_s = q * arm.beta - 1.0;
            for &(u, w) in nodes {
                let s = u * s_max;
                let x = 1.0 - s.powf(q);
                if x <= 0.0 || x >= 1.0 {
                    continue;
                }
                let a_term = (arm.alpha - 1.0) * x.ln();
                let ln_val = ln_q + a_term + pow_s * s.ln() - arm.ln_beta;
                let val = ln_val.exp();
                if val.is_finite() && val > 0.0 {
                    let others = cdf_product_others(active, arm_index, arm.reward, x);
                    seg_sum += w * s_max * val * others;
                }
            }
        } else {
            let span = seg_b - seg_a;
            for &(u, w) in nodes {
                let x = seg_a + span * u;
                if x <= 0.0 || x >= 1.0 {
                    continue;
                }
                let a_term = (arm.alpha - 1.0) * x.ln();
                let b_term = (arm.beta - 1.0) * (-x).ln_1p();
                let ln_pdf = a_term + b_term - arm.ln_beta;
                let val = ln_pdf.exp();
                if val.is_finite() && val > 0.0 {
                    let others = cdf_product_others(active, arm_index, arm.reward, x);
                    seg_sum += w * span * val * others;
                }
            }
        }

        if seg_sum.is_finite() && seg_sum > 0.0 {
            total += seg_sum;
        }
    }
    total
}

fn resolve_degenerate_win_probs(arms: &[(f64, f64, f64)]) -> Vec<f64> {
    let n = arms.len();
    if n == 0 {
        return Vec::new();
    }
    let mut best_reward = f64::NEG_INFINITY;
    let mut any_finite = false;
    for &(_, _, reward) in arms {
        if reward.is_finite() {
            any_finite = true;
            if reward > best_reward {
                best_reward = reward;
            }
        }
    }
    if !any_finite {
        return vec![1.0 / (n as f64); n];
    }
    let tol = 1e-12 * best_reward.abs().max(1.0);
    let mut winners = 0_usize;
    for &(_, _, reward) in arms {
        if reward.is_finite() && (best_reward - reward).abs() <= tol {
            winners += 1;
        }
    }
    let share = 1.0 / (winners.max(1) as f64);
    arms.iter()
        .map(|&(_, _, reward)| {
            if reward.is_finite() && (best_reward - reward).abs() <= tol {
                share
            } else {
                0.0
            }
        })
        .collect()
}

fn resolve_point_mass_win_probs(n: usize, active: &[ActiveArm]) -> Vec<f64> {
    let mut out = vec![0.0_f64; n];
    let mut best_ev = f64::NEG_INFINITY;
    for arm in active {
        let ev = arm.mean() * arm.reward;
        if ev.is_finite() && ev > best_ev {
            best_ev = ev;
        }
    }
    let tol = 1e-12 * best_ev.abs().max(1.0);
    let mut winners = 0_usize;
    for arm in active {
        let ev = arm.mean() * arm.reward;
        if ev.is_finite() && (best_ev - ev).abs() <= tol {
            winners += 1;
        }
    }
    if winners == 0 {
        let share = 1.0 / (active.len().max(1) as f64);
        for arm in active {
            if let Some(slot) = out.get_mut(arm.orig_idx) {
                *slot = share;
            }
        }
        return out;
    }
    let share = 1.0 / (winners as f64);
    for arm in active {
        let ev = arm.mean() * arm.reward;
        if ev.is_finite() && (best_ev - ev).abs() <= tol {
            if let Some(slot) = out.get_mut(arm.orig_idx) {
                *slot = share;
            }
        }
    }
    out
}

/// Exact analytical Thompson-Sampling win probabilities `P(r_i * B_i = max_j r_j * B_j)`
/// for `(alpha, beta, reward_scale)` arms via composite 32-node Gauss-Legendre quadrature
/// and Lentz continued-fraction `regularized_incomplete_beta` (deterministic, zero RNG, sums to `1.0`).
pub fn exact_beta_win_probs(arms: &[(f64, f64, f64)]) -> Vec<f64> {
    let n = arms.len();
    if n == 0 {
        return Vec::new();
    }
    if n == 1 {
        return vec![1.0];
    }

    let mut active = Vec::with_capacity(n);
    for (idx, &(alpha, beta, reward)) in arms.iter().enumerate() {
        if alpha.is_finite()
            && alpha > 0.0
            && beta.is_finite()
            && beta > 0.0
            && reward.is_finite()
            && reward > 0.0
        {
            let ln_beta = ln_gamma(alpha) + ln_gamma(beta) - ln_gamma(alpha + beta);
            active.push(ActiveArm {
                orig_idx: idx,
                alpha,
                beta,
                reward,
                ln_beta,
            });
        }
    }

    if active.is_empty() {
        return resolve_degenerate_win_probs(arms);
    }

    let mut out = vec![0.0_f64; n];
    if active.len() == 1 {
        if let Some(only) = active.first() {
            if let Some(slot) = out.get_mut(only.orig_idx) {
                *slot = 1.0;
            }
        }
        return out;
    }

    let nodes = gauss_legendre_32();
    let mut sum = 0.0_f64;
    for (i_pos, arm) in active.iter().enumerate() {
        let prob = integrate_active_arm(&active, i_pos, nodes);
        if prob.is_finite() && prob > 0.0 {
            if let Some(slot) = out.get_mut(arm.orig_idx) {
                *slot = prob;
            }
            sum += prob;
        }
    }

    if !sum.is_finite() || sum <= 0.0 {
        return resolve_point_mass_win_probs(n, &active);
    }
    for prob in &mut out {
        *prob /= sum;
    }
    out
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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ContextualBanditEngineRaw {
    pub policy_version: String,
    pub holdout_prob: f64,
    pub explore_floor: f64,
    pub min_reward_cents: f64,
    pub contexts: BTreeMap<String, Vec<BanditArmSpec>>,
}

impl From<ContextualBanditEngineRaw> for ContextualBanditEngine {
    fn from(raw: ContextualBanditEngineRaw) -> Self {
        let mut engine = Self {
            policy_version: raw.policy_version,
            holdout_prob: raw.holdout_prob,
            explore_floor: raw.explore_floor,
            min_reward_cents: raw.min_reward_cents,
            contexts: raw.contexts,
            win_probs_cache: BTreeMap::new(),
        };
        engine.rebuild_win_probs_cache();
        engine
    }
}

/// Portable contextual Thompson-Sampling profit bandit with fixed random holdout + explore floor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "ContextualBanditEngineRaw")]
pub struct ContextualBanditEngine {
    pub policy_version: String,
    pub holdout_prob: f64,
    pub explore_floor: f64,
    pub min_reward_cents: f64,
    pub contexts: BTreeMap<String, Vec<BanditArmSpec>>,
    #[serde(skip)]
    win_probs_cache: BTreeMap<String, Vec<(i64, f64)>>,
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

    fn is_arm_eligible(&self, arm: &BanditArmSpec) -> bool {
        arm.unit_reward_cents >= self.min_reward_cents && arm.unit_reward_cents.is_finite()
    }

    fn compute_win_probs_for_arms(&self, arms: &[BanditArmSpec]) -> Vec<(i64, f64)> {
        let mut eligible_ids = Vec::with_capacity(arms.len());
        let mut eligible_specs = Vec::with_capacity(arms.len());
        for arm in arms {
            if self.is_arm_eligible(arm) {
                eligible_ids.push(arm.arm_id);
                eligible_specs.push((arm.alpha, arm.beta, arm.unit_reward_cents));
            }
        }
        if eligible_specs.is_empty() {
            return Vec::new();
        }
        let probs = exact_beta_win_probs(&eligible_specs);
        let mut out: Vec<(i64, f64)> = Vec::with_capacity(eligible_ids.len());
        for (arm_id, prob) in eligible_ids.into_iter().zip(probs) {
            if let Some(existing) = out.iter_mut().find(|x| x.0 == arm_id) {
                existing.1 += prob;
            } else {
                out.push((arm_id, prob));
            }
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
        let vec = if let Some(cached) = self.win_probs_cache.get(context_id) {
            cached.clone()
        } else {
            let Some(arms) = self.contexts.get(context_id) else {
                return BTreeMap::new();
            };
            self.compute_win_probs_for_arms(arms)
        };
        let mut map = BTreeMap::new();
        for (id, prob) in vec {
            *map.entry(id).or_insert(0.0) += prob;
        }
        map
    }

    pub fn decide_arm<R: Rng>(
        &self,
        rng: &mut R,
        context_id: &str,
    ) -> Option<(i64, f64, bool, &'static str)> {
        let arms = self.contexts.get(context_id)?;
        let mut eligible = Vec::with_capacity(arms.len());
        for arm in arms {
            if self.is_arm_eligible(arm) {
                eligible.push(arm);
            }
        }
        let k = eligible.len();
        if k == 0 {
            return None;
        }
        let unif_p = 1.0 / (k as f64);
        let holdout_prob = sanitize_unit_prob(self.holdout_prob);
        let explore_floor = sanitize_unit_prob(self.explore_floor);

        if rng.gen_range(0.0_f64..1.0_f64) < holdout_prob {
            let idx = rng.gen_range(0..k);
            let chosen = eligible[idx];
            return Some((chosen.arm_id, unif_p, true, "random_holdout"));
        }

        let (chosen, is_explore) = if rng.gen_range(0.0_f64..1.0_f64) < explore_floor {
            let idx = rng.gen_range(0..k);
            (eligible[idx], true)
        } else {
            let mut best: Option<&BanditArmSpec> = None;
            let mut best_ev = f64::NEG_INFINITY;
            for arm in eligible {
                let ev = sample_beta(rng, arm.alpha, arm.beta) * arm.unit_reward_cents;
                if best.is_none() || ev > best_ev {
                    best_ev = ev;
                    best = Some(arm);
                }
            }
            (best?, false)
        };

        let p_ts = if let Some(cached) = self.win_probs_cache.get(context_id) {
            cached
                .iter()
                .find(|&&(id, _)| id == chosen.arm_id)
                .map(|&(_, p)| p)
                .unwrap_or(unif_p)
        } else {
            self.compute_win_probs_for_arms(arms)
                .iter()
                .find(|&&(id, _)| id == chosen.arm_id)
                .map(|&(_, p)| p)
                .unwrap_or(unif_p)
        };
        let raw_propensity = explore_floor * unif_p + (1.0 - explore_floor) * p_ts;
        let propensity = if raw_propensity.is_finite() {
            raw_propensity.clamp(0.01, 1.0)
        } else {
            unif_p.clamp(0.01, 1.0)
        };
        Some((chosen.arm_id, propensity, is_explore, "bandit"))
    }

    pub fn decide<R: Rng>(&self, rng: &mut R, context_id: &str) -> Option<EngineDecision> {
        let (arm_id, propensity_score, is_exploration, channel) =
            self.decide_arm(rng, context_id)?;
        Some(EngineDecision {
            channel: channel.to_string(),
            context_id: context_id.to_string(),
            arm_id,
            propensity_score,
            is_exploration,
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
    evaluate_policy_counterfactual_dyn(events, &target_prob)
}

#[inline(never)]
fn evaluate_policy_counterfactual_dyn(
    events: &[LoggedBanditEvent],
    target_prob: &dyn Fn(&str, i64) -> f64,
) -> OffPolicySummary {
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

/// Exact O(k) Pool-Adjacent-Violators Algorithm (PAVA) returning a monotone non-decreasing
/// vector of length `values.len()` preserving the weighted average. Missing, non-finite,
/// or non-positive weights default to `1.0`; non-finite values are treated as `0.0`.
pub fn pava_isotonic_nondecreasing(values: &[f64], weights: &[f64]) -> Vec<f64> {
    let n = values.len();
    if n == 0 {
        return Vec::new();
    }

    // Stack of pooled blocks: (block_mean, block_weight, block_len).
    let mut blocks: Vec<(f64, f64, usize)> = Vec::with_capacity(n);
    for (i, &raw_v) in values.iter().enumerate() {
        let v = if raw_v.is_finite() { raw_v } else { 0.0 };
        let w = weights
            .get(i)
            .copied()
            .filter(|wt| wt.is_finite() && *wt > 0.0)
            .unwrap_or(1.0);
        blocks.push((v, w, 1));

        while blocks.len() >= 2 {
            let len = blocks.len();
            let (Some(&(m_prev, w_prev, c_prev)), Some(&(m_curr, w_curr, c_curr))) =
                (blocks.get(len - 2), blocks.get(len - 1))
            else {
                break;
            };
            if m_prev <= m_curr {
                break;
            }
            let total_w = w_prev + w_curr;
            let merged_mean = if total_w.is_finite() && total_w > 0.0 {
                m_prev + (w_curr / total_w) * (m_curr - m_prev)
            } else {
                let hw_prev = 0.5 * w_prev;
                let hw_curr = 0.5 * w_curr;
                let h_sum = hw_prev + hw_curr;
                if h_sum.is_finite() && h_sum > 0.0 {
                    m_prev + (hw_curr / h_sum) * (m_curr - m_prev)
                } else {
                    0.5 * (m_prev + m_curr)
                }
            };
            let merged_w = if total_w.is_finite() && total_w > 0.0 {
                total_w
            } else {
                f64::MAX * 0.5
            };
            let merged_c = c_prev.saturating_add(c_curr);
            blocks.pop();
            if let Some(last) = blocks.last_mut() {
                *last = (merged_mean, merged_w, merged_c);
            }
        }
    }

    let mut out = Vec::with_capacity(n);
    for (mean, _, count) in blocks {
        let safe_mean = if mean.is_finite() { mean } else { 0.0 };
        for _ in 0..count {
            out.push(safe_mean);
        }
    }
    out
}

/// Empirical-Bayes hierarchical Beta prior estimated from grouped binomial counts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HierarchicalBetaPrior {
    pub alpha: f64,
    pub beta: f64,
    pub pooled_mean: f64,
    pub concentration: f64,
}

/// Estimates a hierarchical Beta prior across groups using the Kleinman/Skellam
/// method-of-moments Beta-Binomial estimator with an anchor pseudo-count.
/// Falls back to the sanitized anchor prior when fewer than 2 non-empty groups
/// exist or `total_n < 30.0`.
pub fn empirical_bayes_beta_prior(
    group_counts: &[(f64, f64)],
    anchor_alpha: f64,
    anchor_beta: f64,
    min_kappa: f64,
    max_kappa: f64,
) -> HierarchicalBetaPrior {
    let safe_a = if anchor_alpha.is_finite() {
        anchor_alpha.max(1e-3)
    } else {
        1e-3
    };
    let safe_b = if anchor_beta.is_finite() {
        anchor_beta.max(1e-3)
    } else {
        1e-3
    };
    let anchor_n = safe_a + safe_b;
    let anchor_mu = (safe_a / anchor_n).clamp(1e-4, 1.0 - 1e-4);

    let lo_k = if min_kappa.is_finite() {
        min_kappa.max(1e-2)
    } else {
        1.0
    };
    let hi_k = if max_kappa.is_finite() {
        max_kappa.max(lo_k)
    } else {
        lo_k.max(200.0)
    };

    let mut valid: Vec<(f64, f64)> = Vec::with_capacity(group_counts.len());
    let mut total_n = 0.0_f64;
    let mut sum_succ = 0.0_f64;
    for &(succ, fail) in group_counts {
        if !succ.is_finite() || !fail.is_finite() || succ < 0.0 || fail < 0.0 {
            continue;
        }
        let n_g = succ + fail;
        if !n_g.is_finite() || n_g <= 0.0 {
            continue;
        }
        valid.push((succ, n_g));
        total_n += n_g;
        sum_succ += succ;
    }

    if valid.len() < 2 || !total_n.is_finite() || total_n < 30.0 {
        return HierarchicalBetaPrior {
            alpha: safe_a,
            beta: safe_b,
            pooled_mean: anchor_mu,
            concentration: anchor_n,
        };
    }

    let pooled_mu =
        ((anchor_n * anchor_mu + sum_succ) / (anchor_n + total_n)).clamp(1e-4, 1.0 - 1e-4);
    let emp_mu = (sum_succ / total_n).clamp(1e-4, 1.0 - 1e-4);
    let v_emp = emp_mu * (1.0 - emp_mu);
    let k = valid.len() as f64;
    let mut q = 0.0_f64;
    let mut sum_n2 = 0.0_f64;
    for &(succ, n_g) in &valid {
        let p_g = (succ / n_g).clamp(0.0, 1.0);
        let diff = p_g - emp_mu;
        q += n_g * diff * diff;
        sum_n2 += n_g * n_g;
    }

    let denom = total_n - (sum_n2 / total_n);
    let eff_denom = denom - (k - 1.0);
    let sigma_b_sq = if eff_denom.is_finite() && eff_denom > 1e-9 && q.is_finite() {
        ((q - (k - 1.0) * v_emp) / eff_denom).max(0.0)
    } else {
        0.0
    };
    let v_bin = pooled_mu * (1.0 - pooled_mu);
    let kappa_raw = if !sigma_b_sq.is_finite() || sigma_b_sq <= 1e-6 {
        hi_k
    } else {
        (v_bin / sigma_b_sq) - 1.0
    };
    let kappa = if kappa_raw.is_finite() {
        kappa_raw.clamp(lo_k, hi_k)
    } else {
        hi_k
    };

    let alpha = (pooled_mu * kappa).max(1e-3);
    let beta = ((1.0 - pooled_mu) * kappa).max(1e-3);
    let concentration = alpha + beta;

    HierarchicalBetaPrior {
        alpha,
        beta,
        pooled_mean: pooled_mu,
        concentration,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::StdRng;
    use rand::SeedableRng;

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

    #[test]
    fn regularized_incomplete_beta_matches_analytical_values() {
        assert!((regularized_incomplete_beta(0.5, 1.0, 1.0) - 0.5).abs() < 1e-12);
        assert!((regularized_incomplete_beta(0.5, 2.0, 1.0) - 0.25).abs() < 1e-12);
        assert!((regularized_incomplete_beta(0.5, 1.0, 2.0) - 0.75).abs() < 1e-12);
        assert!((regularized_incomplete_beta(0.5, 2.0, 2.0) - 0.5).abs() < 1e-12);
        assert!(regularized_incomplete_beta(0.0, 2.0, 3.0).abs() < 1e-15);
        assert!((regularized_incomplete_beta(1.0, 2.0, 3.0) - 1.0).abs() < 1e-15);
        assert!(regularized_incomplete_beta(f64::NAN, 2.0, 3.0).abs() < 1e-15);
        assert!((regularized_incomplete_beta(0.9, 5_000.0, 5_000.0) - 1.0).abs() < 1e-12);
        assert!(regularized_incomplete_beta(0.1, 5_000.0, 5_000.0).abs() < 1e-12);
    }

    #[test]
    fn exact_beta_win_probs_matches_analytical_integrals_and_reward_scaling() {
        for k in [2_usize, 3, 4] {
            let arms = vec![(1.0, 1.0, 1.0); k];
            let probs = exact_beta_win_probs(&arms);
            assert_eq!(probs.len(), k);
            let expected = 1.0 / (k as f64);
            let sum: f64 = probs.iter().sum();
            assert!((sum - 1.0).abs() < 1e-12);
            for &p in &probs {
                assert!((p - expected).abs() < 1e-12);
            }
        }

        // Exact Beta(2, 1) vs Beta(1, 1): integral_0^1 (2x) * x dx = 2/3.
        let beta21 = exact_beta_win_probs(&[(2.0, 1.0, 1.0), (1.0, 1.0, 1.0)]);
        assert_eq!(beta21.len(), 2);
        if let (Some(&p0), Some(&p1)) = (beta21.first(), beta21.get(1)) {
            assert!((p0 - 2.0 / 3.0).abs() < 1e-12);
            assert!((p1 - 1.0 / 3.0).abs() < 1e-12);
            assert!((p0 + p1 - 1.0).abs() < 1e-12);
        }

        // Exact reward scaling: P(2*U0 > U1) = 3/4, P(U1 > 2*U0) = 1/4.
        let scaled = exact_beta_win_probs(&[(1.0, 1.0, 2.0), (1.0, 1.0, 1.0)]);
        assert_eq!(scaled.len(), 2);
        if let (Some(&p0), Some(&p1)) = (scaled.first(), scaled.get(1)) {
            assert!((p0 - 0.75).abs() < 1e-12);
            assert!((p1 - 0.25).abs() < 1e-12);
            assert!((p0 + p1 - 1.0).abs() < 1e-12);
        }
    }

    #[test]
    fn exact_beta_win_probs_handles_singular_sharp_and_degenerate_arms() {
        assert!(exact_beta_win_probs(&[]).is_empty());

        let single = exact_beta_win_probs(&[(0.8, 7.2, 1100.0)]);
        assert_eq!(single.len(), 1);
        if let Some(&p0) = single.first() {
            assert!((p0 - 1.0).abs() < 1e-12);
        }

        // Orient prior with alpha < 1 singularity and unequal rewards; verify vs Monte Carlo.
        let orient_arms = [(0.8, 7.2, 1100.0), (1.1, 6.9, 800.0), (2.2, 5.8, 400.0)];
        let exact = exact_beta_win_probs(&orient_arms);
        assert_eq!(exact.len(), 3);
        let exact_sum: f64 = exact.iter().sum();
        assert!((exact_sum - 1.0).abs() < 1e-12);

        let mut rng = StdRng::seed_from_u64(2026);
        let mut wins = [0_usize; 3];
        let draws = 20_000_usize;
        for _ in 0..draws {
            let mut best_i = 0_usize;
            let mut best_v = f64::NEG_INFINITY;
            for (i, &(a, b, r)) in orient_arms.iter().enumerate() {
                let v = sample_beta(&mut rng, a, b) * r;
                if v > best_v {
                    best_v = v;
                    best_i = i;
                }
            }
            if let Some(slot) = wins.get_mut(best_i) {
                *slot += 1;
            }
        }
        for (&p_exact, &w_cnt) in exact.iter().zip(wins.iter()) {
            let p_mc = (w_cnt as f64) / (draws as f64);
            assert!(p_exact.is_finite() && p_exact > 0.0);
            assert!((p_exact - p_mc).abs() < 0.015);
        }

        // Sharp high-sample posteriors + Jeffreys (0.5, 0.5) symmetry.
        let sharp = exact_beta_win_probs(&[(200.0, 800.0, 1.0), (260.0, 740.0, 1.0)]);
        if let (Some(&p0), Some(&p1)) = (sharp.first(), sharp.get(1)) {
            assert!((p0 + p1 - 1.0).abs() < 1e-12);
            assert!(p1 > 0.99);
        }
        let jeffreys = exact_beta_win_probs(&[(0.5, 0.5, 1.0), (0.5, 0.5, 1.0)]);
        if let (Some(&p0), Some(&p1)) = (jeffreys.first(), jeffreys.get(1)) {
            assert!((p0 - 0.5).abs() < 1e-10);
            assert!((p1 - 0.5).abs() < 1e-10);
        }

        // Degenerate reward_scale <= 0, invalid alpha/beta, and NaN cases.
        let mixed = [
            (2.0, 5.0, 1_000.0),
            (50.0, 1.0, 0.0),
            (50.0, 1.0, -200.0),
            (0.0, 5.0, 900.0),
            (f64::NAN, 1.0, 900.0),
        ];
        let mixed_p = exact_beta_win_probs(&mixed);
        assert_eq!(mixed_p.len(), 5);
        if let Some(&p0) = mixed_p.first() {
            assert!((p0 - 1.0).abs() < 1e-12);
        }
        for &p in mixed_p.iter().skip(1) {
            assert!(p.abs() < 1e-15);
        }

        let all_bad = exact_beta_win_probs(&[(0.0, 1.0, 0.0), (1.0, 0.0, 0.0)]);
        assert_eq!(all_bad.len(), 2);
        if let (Some(&p0), Some(&p1)) = (all_bad.first(), all_bad.get(1)) {
            assert!((p0 - 0.5).abs() < 1e-12);
            assert!((p1 - 0.5).abs() < 1e-12);
        }
    }

    #[test]
    fn pava_isotonic_nondecreasing_handles_monotone_inverted_weighted_and_edges() {
        assert!(pava_isotonic_nondecreasing(&[], &[]).is_empty());

        let mono = [0.1, 0.25, 0.25, 0.6, 0.9];
        let mono_fit = pava_isotonic_nondecreasing(&mono, &[1.0, 2.0, 3.0, 1.0, 4.0]);
        assert_eq!(mono_fit.len(), mono.len());
        for (&got, &want) in mono_fit.iter().zip(mono.iter()) {
            assert!((got - want).abs() < 1e-12);
        }

        // Completely inverted sequence pools into a single weighted mean.
        let inv = [10.0, 6.0, 2.0];
        let inv_w = [1.0, 2.0, 5.0];
        let inv_fit = pava_isotonic_nondecreasing(&inv, &inv_w);
        let expected_mean = (10.0 * 1.0 + 6.0 * 2.0 + 2.0 * 5.0) / 8.0;
        for &val in &inv_fit {
            assert!((val - expected_mean).abs() < 1e-12);
        }

        // Multi-block pooling with cascading backward merge and missing/bad weights + NaN value.
        let vals = [0.2, 0.8, 0.4, 0.3, f64::NAN, 0.9];
        let wts = [2.0, 1.0, 3.0, -5.0]; // -5.0 and missing entries default to 1.0; NaN value -> 0.0
        let fit = pava_isotonic_nondecreasing(&vals, &wts);
        assert_eq!(fit.len(), vals.len());
        for pair in fit.windows(2) {
            if let (Some(&a), Some(&b)) = (pair.first(), pair.get(1)) {
                assert!(a <= b + 1e-12, "Non-monotone pair: {a} > {b}");
            }
        }
        let eff_vals = [0.2, 0.8, 0.4, 0.3, 0.0, 0.9];
        let eff_wts = [2.0, 1.0, 3.0, 1.0, 1.0, 1.0];
        let w_sum: f64 = eff_wts.iter().sum();
        let raw_wavg: f64 = eff_vals
            .iter()
            .zip(eff_wts.iter())
            .map(|(v, w)| v * w)
            .sum::<f64>()
            / w_sum;
        let fit_wavg: f64 = fit
            .iter()
            .zip(eff_wts.iter())
            .map(|(v, w)| v * w)
            .sum::<f64>()
            / w_sum;
        assert!((fit_wavg - raw_wavg).abs() < 1e-12);
    }

    #[test]
    fn empirical_bayes_beta_prior_cold_start_dispersion_and_shrinkage() {
        // Cold-start with total_n < 30 returns exact anchor.
        let small = [(3.0, 7.0), (2.0, 8.0), (1.0, 8.0)]; // total_n = 29
        let anchor = empirical_bayes_beta_prior(&small, 2.0, 8.0, 1.0, 150.0);
        assert!((anchor.alpha - 2.0).abs() < 1e-12);
        assert!((anchor.beta - 8.0).abs() < 1e-12);
        assert!((anchor.pooled_mean - 0.2).abs() < 1e-12);
        assert!((anchor.concentration - 10.0).abs() < 1e-12);

        // Single non-empty group also returns exact anchor even with total_n >= 30.
        let single_group = [(20.0, 80.0), (0.0, 0.0), (-5.0, 10.0), (f64::NAN, 10.0)];
        let single = empirical_bayes_beta_prior(&single_group, 1.5, 4.5, 1.0, 150.0);
        assert!((single.alpha - 1.5).abs() < 1e-12);
        assert!((single.beta - 4.5).abs() < 1e-12);

        // Heterogeneous groups yield smaller concentration kappa than homogeneous groups.
        let homogeneous = [(25.0, 75.0), (24.0, 76.0), (26.0, 74.0), (25.0, 75.0)];
        let heterogeneous = [(5.0, 95.0), (45.0, 55.0), (80.0, 20.0), (15.0, 85.0)];
        let eb_homo = empirical_bayes_beta_prior(&homogeneous, 1.0, 1.0, 1.0, 150.0);
        let eb_hetero = empirical_bayes_beta_prior(&heterogeneous, 1.0, 1.0, 1.0, 150.0);
        assert!(eb_hetero.concentration < eb_homo.concentration);
        assert!((eb_homo.concentration - 150.0).abs() < 1e-9);
        assert!(eb_hetero.concentration >= 1.0 && eb_hetero.concentration <= 150.0);
        assert!((eb_homo.alpha + eb_homo.beta - eb_homo.concentration).abs() < 1e-12);
        assert!((eb_hetero.alpha + eb_hetero.beta - eb_hetero.concentration).abs() < 1e-12);

        // Sparse cell shrinks smoothly toward the pooled mean.
        let pooled_groups = [(40.0, 60.0), (39.0, 61.0), (41.0, 59.0), (40.0, 60.0)];
        let prior = empirical_bayes_beta_prior(&pooled_groups, 1.0, 1.0, 1.0, 100.0);
        let raw_sparse = 0.0 / 4.0;
        let shrunk_sparse = (prior.alpha + 0.0) / (prior.alpha + prior.beta + 4.0);
        assert!(shrunk_sparse > raw_sparse + 0.30);
        assert!(shrunk_sparse < prior.pooled_mean);
        assert!((shrunk_sparse - prior.pooled_mean).abs() < 0.03);
    }

    #[test]
    fn fuzz_exact_beta_win_probs_simplex_and_monotonicity() {
        let mut rng = StdRng::seed_from_u64(0xB37A_F022_2026_0001);
        let degenerate_cases = [
            (5.0, 5.0, 0.0),
            (5.0, 5.0, -150.0),
            (0.0, 4.0, 900.0),
            (f64::NAN, 3.0, 900.0),
            (4.0, 4.0, f64::INFINITY),
        ];

        for case_idx in 0..64_usize {
            let k = rng.gen_range(2..=5_usize);
            let mut arms: Vec<(f64, f64, f64)> = Vec::with_capacity(k + 1);
            for _ in 0..k {
                let alpha = rng.gen_range(-1.05_f64..4.38_f64).exp();
                let beta = rng.gen_range(-1.05_f64..4.38_f64).exp();
                let reward = rng.gen_range(50.0_f64..2_500.0_f64);
                arms.push((alpha, beta, reward));
            }
            let has_degen = case_idx % 8 == 7;
            if has_degen {
                let d_idx = (case_idx / 8) % degenerate_cases.len();
                if let Some(&degen) = degenerate_cases.get(d_idx) {
                    arms.push(degen);
                }
            }

            let base = exact_beta_win_probs(&arms);
            assert_eq!(base.len(), arms.len());
            let base_sum: f64 = base.iter().sum();
            assert!((base_sum - 1.0).abs() <= 1e-8);
            for &p in &base {
                assert!(p.is_finite() && (0.0..=1.0).contains(&p));
            }
            if has_degen {
                if let Some(&p_degen) = base.last() {
                    assert!(p_degen <= 1e-12);
                }
            }

            let target = case_idx % k;
            let base_target = base.get(target).copied().unwrap_or(0.0);

            // Increasing alpha must never decrease win probability.
            let mut arms_alpha = arms.clone();
            let alpha_bump = rng.gen_range(0.5_f64..10.0_f64);
            if let Some(slot) = arms_alpha.get_mut(target) {
                slot.0 += alpha_bump;
            }
            let probs_alpha = exact_beta_win_probs(&arms_alpha);
            let sum_alpha: f64 = probs_alpha.iter().sum();
            assert!((sum_alpha - 1.0).abs() <= 1e-8);
            for &p in &probs_alpha {
                assert!(p.is_finite() && (0.0..=1.0).contains(&p));
            }
            let next_alpha = probs_alpha.get(target).copied().unwrap_or(0.0);
            assert!(next_alpha + 1e-9 >= base_target);

            // Increasing reward_scale must never decrease win probability.
            let mut arms_reward = arms;
            let reward_mult = rng.gen_range(1.10_f64..2.25_f64);
            if let Some(slot) = arms_reward.get_mut(target) {
                slot.2 *= reward_mult;
            }
            let probs_reward = exact_beta_win_probs(&arms_reward);
            let sum_reward: f64 = probs_reward.iter().sum();
            assert!((sum_reward - 1.0).abs() <= 1e-8);
            for &p in &probs_reward {
                assert!(p.is_finite() && (0.0..=1.0).contains(&p));
            }
            let next_reward = probs_reward.get(target).copied().unwrap_or(0.0);
            assert!(next_reward + 1e-9 >= base_target);
        }
    }

    #[test]
    fn fuzz_contextual_bandit_decide_propensities_floors_and_adversarial_inputs() {
        let mut rng = StdRng::seed_from_u64(0xBA4D_17F0_2026_0500);
        let engine_configs = [
            ("fuzz-healthy", 0.30, 0.10, 400.0, 150_usize, false),
            ("fuzz-high-floor", 0.15, 0.35, 300.0, 100_usize, false),
            (
                "fuzz-nan-inf",
                f64::NAN,
                f64::INFINITY,
                200.0,
                100_usize,
                false,
            ),
            ("fuzz-clamped", -0.5, 1.8, 100.0, 100_usize, false),
            ("fuzz-adversarial", 0.25, 0.15, 350.0, 50_usize, true),
        ];

        let mut total_contexts = 0_usize;
        for &(ver, holdout_raw, explore_raw, min_reward, n_ctx, adversarial) in &engine_configs {
            let mut contexts: BTreeMap<String, Vec<BanditArmSpec>> = BTreeMap::new();
            let mut eligible_by_ctx: BTreeMap<String, Vec<i64>> = BTreeMap::new();

            for c_idx in 0..n_ctx {
                let key = format!("{ver}-{c_idx}");
                let mut specs = Vec::new();
                let mut eligible_ids = Vec::new();

                if adversarial && c_idx % 5 == 0 {
                    // Zero-eligible context (all below floor or non-finite reward).
                    specs.push(BanditArmSpec {
                        arm_id: 901,
                        unit_reward_cents: min_reward - 50.0,
                        alpha: 4.0,
                        beta: 4.0,
                    });
                    specs.push(BanditArmSpec {
                        arm_id: 902,
                        unit_reward_cents: f64::NAN,
                        alpha: 4.0,
                        beta: 4.0,
                    });
                    specs.push(BanditArmSpec {
                        arm_id: 903,
                        unit_reward_cents: f64::INFINITY,
                        alpha: 4.0,
                        beta: 4.0,
                    });
                } else {
                    let k = rng.gen_range(2..=5_usize);
                    for a_idx in 0..k {
                        let arm_id = (a_idx as i64 + 1) * 100;
                        let mut alpha = rng.gen_range(-0.9_f64..3.8_f64).exp();
                        let mut beta = rng.gen_range(-0.9_f64..3.8_f64).exp();
                        if adversarial && a_idx == 0 {
                            match c_idx % 4 {
                                0 => alpha = f64::NAN,
                                1 => beta = f64::INFINITY,
                                2 => alpha = -3.0,
                                _ => beta = 0.0,
                            }
                        }
                        let reward = min_reward + rng.gen_range(0.0_f64..1_200.0_f64);
                        specs.push(BanditArmSpec {
                            arm_id,
                            unit_reward_cents: reward,
                            alpha,
                            beta,
                        });
                        eligible_ids.push(arm_id);
                    }
                    // Floor-violating and non-finite-reward distractors must never be selected.
                    specs.push(BanditArmSpec {
                        arm_id: 9900,
                        unit_reward_cents: min_reward - 10.0,
                        alpha: 100.0,
                        beta: 1.0,
                    });
                    specs.push(BanditArmSpec {
                        arm_id: 9901,
                        unit_reward_cents: f64::NAN,
                        alpha: 100.0,
                        beta: 1.0,
                    });
                }

                contexts.insert(key.clone(), specs);
                eligible_by_ctx.insert(key, eligible_ids);
                total_contexts += 1;
            }

            let engine =
                ContextualBanditEngine::new(ver, holdout_raw, explore_raw, min_reward, contexts);
            let eff_explore = sanitize_unit_prob(explore_raw);

            for (ctx_key, eligible_ids) in &eligible_by_ctx {
                let win_probs = engine.win_probabilities(ctx_key);
                if eligible_ids.is_empty() {
                    assert!(win_probs.is_empty());
                    assert!(engine.decide(&mut rng, ctx_key).is_none());
                    continue;
                }

                let wp_sum: f64 = win_probs.values().sum();
                assert!((wp_sum - 1.0).abs() <= 1e-8);
                for &p in win_probs.values() {
                    assert!(p.is_finite() && (0.0..=1.0).contains(&p));
                }

                let unif_p = 1.0 / (eligible_ids.len() as f64);
                let min_bandit_prop = (eff_explore * unif_p).clamp(0.01, 1.0);

                for _ in 0..3 {
                    let decision = engine.decide(&mut rng, ctx_key);
                    assert!(decision.is_some());
                    if let Some(dec) = decision {
                        assert!(eligible_ids.contains(&dec.arm_id));
                        assert!(dec.propensity_score.is_finite());
                        assert!((0.0..=1.0).contains(&dec.propensity_score));
                        if dec.channel == "random_holdout" {
                            assert!(dec.is_exploration);
                            assert!((dec.propensity_score - unif_p).abs() <= 1e-12);
                        } else {
                            assert_eq!(dec.channel, "bandit");
                            assert!(dec.propensity_score + 1e-12 >= min_bandit_prop);
                            if eff_explore >= 1.0 {
                                assert!(dec.is_exploration);
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(total_contexts, 500);
    }

    #[test]
    fn contextual_bandit_engine_deserialization_populates_cache() {
        let specs = vec![BanditArmSpec {
            arm_id: 1,
            unit_reward_cents: 300.0,
            alpha: 5.0,
            beta: 5.0,
        }];
        let engine = ContextualBanditEngine::new(
            "v1",
            0.1,
            0.1,
            100.0,
            BTreeMap::from([("ctx1".to_string(), specs)]),
        );
        let json = serde_json::to_string(&engine).unwrap();
        let deserialized: ContextualBanditEngine = serde_json::from_str(&json).unwrap();
        assert!(!deserialized.win_probs_cache.is_empty());
        assert!(deserialized.win_probs_cache.contains_key("ctx1"));
    }

    #[test]
    fn srm_chi_square_zero_chi2_returns_exact_one() {
        let res = srm_chi_square(&[50, 50], &[1.0, 1.0]);
        assert_eq!(res.chi_square, 0.0);
        assert_eq!(res.p_value, 1.0);
        assert!(res.passed);
    }

    #[test]
    fn empirical_bayes_kleinman_unbiased_small_cohort() {
        let counts = [(5.0, 5.0), (6.0, 4.0), (5.0, 5.0), (5.0, 5.0)];
        let prior = empirical_bayes_beta_prior(&counts, 2.0, 2.0, 0.1, 1000.0);
        assert!(prior.alpha.is_finite() && prior.alpha > 0.0);
        assert!(prior.beta.is_finite() && prior.beta > 0.0);
    }
}
