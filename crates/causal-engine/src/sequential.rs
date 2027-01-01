//! Anytime-valid sequential testing (Dirichlet-Multinomial mixture-SPRT SRM e-value,
//! Waudby-Smith & Ramdas empirical-Bernstein confidence sequences) and adaptive-data-safe
//! off-policy evaluation (CADR with strictly past-only Empirical-Bayes nuisance model
//! and Switch-DR baseline).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::f64::consts::LN_10;

const HALF_LN_2PI: f64 = 0.918_938_533_204_672_7;
const LANCZOS_G: f64 = 7.0;
const LANCZOS_COEFFS: [f64; 9] = [
    0.999_999_999_999_809_9,
    676.520_368_121_885_1,
    -1_259.139_216_722_402_8,
    771.323_428_777_653_1,
    -176.615_029_162_140_6,
    12.507_343_278_686_905,
    -0.138_571_095_265_720_12,
    9.984_369_578_019_572e-6,
    1.505_632_735_149_311_6e-7,
];

const DEFAULT_SRM_CONCENTRATION: f64 = 20.0;
const MIN_LOG_E: f64 = -50.0;
const MAX_LOG_E: f64 = 300.0;
const SRM_ALERT_ALPHA: f64 = 0.01;

const CS_MAX_LAMBDA: f64 = 0.5;
const CS_MIN_VAR: f64 = 1e-4;
const CS_DEFAULT_ALPHA: f64 = 0.05;

const CADR_GLOBAL_PRIOR_W: f64 = 5.0;
const CADR_CELL_SHRINK_W: f64 = 8.0;
const CADR_INITIAL_GLOBAL_FRAC: f64 = 0.20;
const CADR_MIN_PROPENSITY: f64 = 1e-3;
const CADR_MAX_WEIGHT: f64 = 1_000.0;
const CADR_SWITCH_TAU: f64 = 10.0;
const CADR_SIGMA_FLOOR_FRAC: f64 = 0.15;
const CADR_PRIOR_STD_FRAC: f64 = 0.50;
const CADR_VAR_PRIOR_N: f64 = 5.0;
const CADR_CLIP_LOW_MULT: f64 = -2.0;
const CADR_CLIP_HIGH_MULT: f64 = 3.0;
const Z_95: f64 = 1.959_963_984_540_054;

/// Natural log of the Gamma function (`ln Gamma(z)` for `z > 0`), computed via
/// the Lanczos approximation (`g = 7`, 9 coefficients) with the recurrence
/// `ln Gamma(z) = ln Gamma(z + 1) - ln(z)` for `0 < z < 0.5`. Accurate to
/// `< 1e-12` for `z > 0`. Returns `0.0` on NaN, non-finite inputs, or `z <= 0.0`.
pub fn ln_gamma(z: f64) -> f64 {
    if !z.is_finite() || z <= 0.0 {
        return 0.0;
    }
    let mut z_work = z;
    let mut shift = 0.0;
    if z_work < 0.5 {
        shift = -z_work.ln();
        z_work += 1.0;
    }

    let [c0, rest @ ..] = LANCZOS_COEFFS;
    let zm1 = z_work - 1.0;
    let mut x = c0;
    for (idx, &coeff) in rest.iter().enumerate() {
        x += coeff / (zm1 + ((idx + 1) as f64));
    }
    if !x.is_finite() || x <= 0.0 {
        return 0.0;
    }
    let t = zm1 + LANCZOS_G + 0.5;
    if !t.is_finite() || t <= 0.0 {
        return 0.0;
    }
    let res = HALF_LN_2PI + (zm1 + 0.5) * t.ln() - t + x.ln() + shift;
    if res.is_finite() {
        res
    } else {
        0.0
    }
}

/// Anytime-valid sequential Sample Ratio Mismatch summary from a Dirichlet-Multinomial
/// mixture-SPRT Bayes factor (e-process).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SequentialSrm {
    pub e_value: f64,
    pub log10_e_value: f64,
    pub always_valid_p: f64,
    pub total_n: usize,
    pub concentration: f64,
    pub alert: bool,
}

/// Exact Dirichlet-Multinomial mixture-SPRT Bayes factor for continuous SRM monitoring:
/// `log_e = ln_gamma(c) - ln_gamma(c + n) + sum_j [ln_gamma(c * p_j + n_j) - ln_gamma(c * p_j) - n_j * ln(p_j)]`.
///
/// Expected ratios are normalized to probabilities. Non-finite or `< 1.0` concentrations
/// fall back to `20.0`. Log e-values are clamped to `[-50.0, 300.0]` before exponentiation
/// so outputs remain strictly finite and positive.
pub fn sequential_srm_evalue(
    observed: &[usize],
    expected_ratios: &[f64],
    concentration: f64,
) -> SequentialSrm {
    let c = if concentration.is_finite() && concentration >= 1.0 {
        concentration
    } else {
        DEFAULT_SRM_CONCENTRATION
    };
    let total_n = observed
        .iter()
        .fold(0_usize, |acc, &count| acc.saturating_add(count));
    let invalid_ratios = expected_ratios.iter().any(|&r| !r.is_finite() || r < 0.0);
    let ratio_sum: f64 = expected_ratios.iter().sum();

    if total_n == 0
        || observed.len() != expected_ratios.len()
        || observed.len() < 2
        || invalid_ratios
        || !ratio_sum.is_finite()
        || ratio_sum <= 0.0
    {
        return SequentialSrm {
            e_value: 1.0,
            log10_e_value: 0.0,
            always_valid_p: 1.0,
            total_n,
            concentration: c,
            alert: false,
        };
    }

    let impossible_arm = observed
        .iter()
        .zip(expected_ratios.iter())
        .any(|(&n_j, &r_j)| (r_j / ratio_sum) <= 0.0 && n_j > 0);

    let log_e_raw = if impossible_arm {
        MAX_LOG_E
    } else {
        let mut acc = ln_gamma(c) - ln_gamma(c + (total_n as f64));
        for (&n_j, &r_j) in observed.iter().zip(expected_ratios.iter()) {
            let p_j = r_j / ratio_sum;
            if p_j <= 0.0 || n_j == 0 {
                continue;
            }
            let alpha_j = c * p_j;
            let n_jf = n_j as f64;
            acc += ln_gamma(alpha_j + n_jf) - ln_gamma(alpha_j) - n_jf * p_j.ln();
        }
        acc
    };

    let log_e = if log_e_raw.is_finite() {
        log_e_raw.clamp(MIN_LOG_E, MAX_LOG_E)
    } else {
        0.0
    };
    let e_value = log_e.exp();
    let log10_e_value = log_e / LN_10;
    let always_valid_p = (1.0 / e_value).clamp(0.0, 1.0);
    let alert = total_n >= crate::SRM_MIN_N && always_valid_p < SRM_ALERT_ALPHA;

    SequentialSrm {
        e_value,
        log10_e_value,
        always_valid_p,
        total_n,
        concentration: c,
        alert,
    }
}

/// Time-uniform empirical-Bernstein confidence sequence endpoint summary.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfidenceSequence {
    pub mean: f64,
    pub ci_low: f64,
    pub ci_high: f64,
    pub n: usize,
}

/// Waudby-Smith & Ramdas (2024) Theorem 2 predictable plug-in empirical-Bernstein
/// confidence sequence (PrPl-EB CS), valid uniformly over all sample sizes `t >= 1`.
///
/// Finite observations are normalized and clamped into `[lower_bound, upper_bound]`;
/// non-finite values are ignored. The reported `mean` is the predictable-lambda-weighted
/// estimator mapped back to the original scale and guaranteed to lie in `[ci_low, ci_high]`.
pub fn anytime_confidence_sequence(
    values: &[f64],
    lower_bound: f64,
    upper_bound: f64,
    alpha: f64,
) -> ConfidenceSequence {
    let bounds_valid =
        lower_bound.is_finite() && upper_bound.is_finite() && upper_bound > lower_bound;
    if !bounds_valid {
        let mut sum = 0.0;
        let mut count = 0_usize;
        for &v in values {
            if v.is_finite() {
                sum += v;
                count += 1;
            }
        }
        let mean = if count > 0 { sum / (count as f64) } else { 0.0 };
        return ConfidenceSequence {
            mean,
            ci_low: mean,
            ci_high: mean,
            n: count,
        };
    }

    let range = upper_bound - lower_bound;
    let alpha_safe = if alpha.is_finite() {
        alpha.clamp(1e-12, 0.999_999)
    } else {
        CS_DEFAULT_ALPHA
    };
    let log_inv_alpha = (2.0 / alpha_safe).ln();

    let mut sum_y = 0.0;
    let mut sum_var = 0.0;
    let mut sum_lam = 0.0;
    let mut sum_lam_y = 0.0;
    let mut sum_v_psi = 0.0;
    let mut t = 0_usize;

    for &v in values {
        if !v.is_finite() {
            continue;
        }
        t += 1;
        let y = ((v - lower_bound) / range).clamp(0.0, 1.0);
        let t_f = t as f64;

        // Strictly predictable plug-in mean and variance from observations 1..(t - 1).
        let mu_prev = (0.5 + sum_y) / t_f;
        let v_prev = (0.25 + sum_var) / t_f;
        let t_scale = t_f * (t_f + 1.0).ln();
        let lam = (2.0 * log_inv_alpha / (t_scale * v_prev.max(CS_MIN_VAR)))
            .sqrt()
            .min(CS_MAX_LAMBDA);
        let psi_e = -(1.0 - lam).ln() - lam;

        sum_lam += lam;
        sum_lam_y += lam * y;
        let diff_prev = y - mu_prev;
        sum_v_psi += diff_prev * diff_prev * psi_e;

        sum_y += y;
        let mu_curr = (0.5 + sum_y) / (t_f + 1.0);
        let diff_curr = y - mu_curr;
        sum_var += diff_curr * diff_curr;
    }

    if t == 0 || sum_lam <= 0.0 || !sum_lam.is_finite() {
        let midpoint = 0.5 * (lower_bound + upper_bound);
        return ConfidenceSequence {
            mean: midpoint,
            ci_low: lower_bound,
            ci_high: upper_bound,
            n: 0,
        };
    }

    let center = sum_lam_y / sum_lam;
    let width = ((log_inv_alpha + sum_v_psi) / sum_lam).max(0.0);
    let mean = (lower_bound + range * center).clamp(lower_bound, upper_bound);
    let ci_low = (lower_bound + range * (center - width))
        .clamp(lower_bound, upper_bound)
        .min(mean);
    let ci_high = (lower_bound + range * (center + width))
        .clamp(lower_bound, upper_bound)
        .max(mean);

    ConfidenceSequence {
        mean,
        ci_low,
        ci_high,
        n: t,
    }
}

/// Summary of a Contextual Adaptive Doubly Robust (CADR) off-policy evaluation,
/// including an anytime-valid empirical-Bernstein CS over clipped pseudo-outcomes
/// and a Switch-DR point estimate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CadrSummary {
    pub cadr_ev_cents: f64,
    pub cadr_se_cents: f64,
    pub cadr_ci_low_cents: f64,
    pub cadr_ci_high_cents: f64,
    pub anytime_ci_low_cents: f64,
    pub anytime_ci_high_cents: f64,
    pub switch_dr_ev_cents: f64,
    pub kish_ess: f64,
    pub max_weight: f64,
    pub n: usize,
}

fn zero_cadr_summary() -> CadrSummary {
    CadrSummary {
        cadr_ev_cents: 0.0,
        cadr_se_cents: 0.0,
        cadr_ci_low_cents: 0.0,
        cadr_ci_high_cents: 0.0,
        anytime_ci_low_cents: 0.0,
        anytime_ci_high_cents: 0.0,
        switch_dr_ev_cents: 0.0,
        kish_ess: 0.0,
        max_weight: 0.0,
        n: 0,
    }
}

fn predict_mean<'a>(
    global_sum: f64,
    global_n: usize,
    arm_stats: &[(i64, f64, usize)],
    cell_stats: &BTreeMap<(&'a str, i64), (f64, usize)>,
    context_id: &'a str,
    arm_id: i64,
    cap_safe: f64,
) -> f64 {
    let global_mean = if global_n > 0 {
        global_sum / (global_n as f64)
    } else {
        CADR_INITIAL_GLOBAL_FRAC * cap_safe
    };
    let (sum_a, n_a) = arm_stats
        .iter()
        .find(|&&(id, _, _)| id == arm_id)
        .map(|&(_, s, n)| (s, n))
        .unwrap_or((0.0, 0));
    let mu_arm = (CADR_GLOBAL_PRIOR_W * global_mean + sum_a) / (CADR_GLOBAL_PRIOR_W + (n_a as f64));
    let (sum_sa, n_sa) = cell_stats
        .get(&(context_id, arm_id))
        .copied()
        .unwrap_or((0.0, 0));
    (CADR_CELL_SHRINK_W * mu_arm + sum_sa) / (CADR_CELL_SHRINK_W + (n_sa as f64))
}

/// Evaluates a target policy under adaptively collected bandit logs (e.g., Thompson Sampling)
/// using Contextual Adaptive Doubly Robust estimation (Bibaut et al., 2021).
///
/// The caller must provide `events` in chronological order. Both the hierarchical
/// Empirical-Bayes reward model and the inverse-std adaptive weights use strictly
/// past observations (`0..t`) to avoid future leakage.
///
/// Note: `anytime_ci_low_cents` and `anytime_ci_high_cents` are computed via
/// [`anytime_confidence_sequence`] over pseudo-outcomes `psi_t` clipped to
/// `[-2.0 * cap_safe, 3.0 * cap_safe]` so the empirical-Bernstein CS remains
/// mathematically valid for bounded scores and informative under moderate skew.
pub fn evaluate_policy_cadr<F>(
    events: &[crate::LoggedBanditEvent],
    arm_ids: &[i64],
    target_prob: F,
    reward_cap_cents: f64,
) -> CadrSummary
where
    F: Fn(&str, i64) -> f64,
{
    evaluate_policy_cadr_dyn(events, arm_ids, &target_prob, reward_cap_cents)
}

#[inline(never)]
fn evaluate_policy_cadr_dyn(
    events: &[crate::LoggedBanditEvent],
    arm_ids: &[i64],
    target_prob: &dyn Fn(&str, i64) -> f64,
    reward_cap_cents: f64,
) -> CadrSummary {
    if events.is_empty() || arm_ids.is_empty() {
        return zero_cadr_summary();
    }

    let cap_safe = if reward_cap_cents.is_finite() && reward_cap_cents > 0.0 {
        reward_cap_cents
    } else {
        1.0
    };
    let sigma_floor = CADR_SIGMA_FLOOR_FRAC * cap_safe;
    let prior_std = CADR_PRIOR_STD_FRAC * cap_safe;
    let prior_var = prior_std * prior_std;
    let cs_low_bound = CADR_CLIP_LOW_MULT * cap_safe;
    let cs_high_bound = CADR_CLIP_HIGH_MULT * cap_safe;

    let mut global_sum = 0.0;
    let mut global_n = 0_usize;
    let mut arm_stats: Vec<(i64, f64, usize)> = Vec::with_capacity(arm_ids.len());
    let mut cell_stats: BTreeMap<(&str, i64), (f64, usize)> = BTreeMap::new();

    // Welford tracker for strictly past-only conditional variance of psi_t.
    let mut psi_count = 0_usize;
    let mut psi_mean = 0.0;
    let mut psi_m2 = 0.0;

    let mut weighted_scores: Vec<(f64, f64)> = Vec::with_capacity(events.len());
    let mut clipped_psi: Vec<f64> = Vec::with_capacity(events.len());

    let mut sum_gamma = 0.0;
    let mut sum_gamma_psi = 0.0;
    let mut sum_switch = 0.0;
    let mut sum_w = 0.0;
    let mut sum_w2 = 0.0;
    let mut max_weight = 0.0_f64;

    for ev in events {
        if !ev.reward_cents.is_finite() || !ev.propensity_score.is_finite() {
            continue;
        }
        let ctx = ev.context_id.as_str();
        let propensity = ev.propensity_score.clamp(CADR_MIN_PROPENSITY, 1.0);
        let p_obs_raw = target_prob(ctx, ev.arm_id);
        let p_obs = if p_obs_raw.is_finite() {
            p_obs_raw.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let w_t = (p_obs / propensity).min(CADR_MAX_WEIGHT);

        let mut dm_t = 0.0;
        for &arm_id in arm_ids {
            let p_a_raw = target_prob(ctx, arm_id);
            let p_a = if p_a_raw.is_finite() {
                p_a_raw.clamp(0.0, 1.0)
            } else {
                0.0
            };
            if p_a > 0.0 {
                let mu_a = predict_mean(
                    global_sum,
                    global_n,
                    &arm_stats,
                    &cell_stats,
                    ctx,
                    arm_id,
                    cap_safe,
                );
                dm_t += p_a * mu_a;
            }
        }

        let mu_obs = predict_mean(
            global_sum,
            global_n,
            &arm_stats,
            &cell_stats,
            ctx,
            ev.arm_id,
            cap_safe,
        );
        let psi_t = dm_t + w_t * (ev.reward_cents - mu_obs);
        let switch_t = if w_t <= CADR_SWITCH_TAU { psi_t } else { dm_t };

        let past_var =
            (CADR_VAR_PRIOR_N * prior_var + psi_m2) / (CADR_VAR_PRIOR_N + (psi_count as f64));
        let past_std = past_var.max(0.0).sqrt();
        let gamma_t = 1.0 / past_std.max(sigma_floor);

        weighted_scores.push((gamma_t, psi_t));
        clipped_psi.push(psi_t.clamp(cs_low_bound, cs_high_bound));

        sum_gamma += gamma_t;
        sum_gamma_psi += gamma_t * psi_t;
        sum_switch += switch_t;
        sum_w += w_t;
        sum_w2 += w_t * w_t;
        max_weight = max_weight.max(w_t);

        // Update strictly past-only Empirical-Bayes model and score variance tracker.
        global_sum += ev.reward_cents;
        global_n += 1;
        if let Some((_, sum_a, n_a)) = arm_stats.iter_mut().find(|(id, _, _)| *id == ev.arm_id) {
            *sum_a += ev.reward_cents;
            *n_a += 1;
        } else {
            arm_stats.push((ev.arm_id, ev.reward_cents, 1));
        }
        let cell_entry = cell_stats.entry((ctx, ev.arm_id)).or_insert((0.0, 0));
        cell_entry.0 += ev.reward_cents;
        cell_entry.1 += 1;

        psi_count += 1;
        let delta = psi_t - psi_mean;
        psi_mean += delta / (psi_count as f64);
        let delta2 = psi_t - psi_mean;
        psi_m2 += delta * delta2;
    }

    let n = weighted_scores.len();
    if n == 0 || sum_gamma <= 0.0 || !sum_gamma.is_finite() {
        return zero_cadr_summary();
    }

    let cadr_ev_cents = sum_gamma_psi / sum_gamma;
    let var_num: f64 = weighted_scores
        .iter()
        .map(|&(gamma_t, psi_t)| {
            let diff = psi_t - cadr_ev_cents;
            gamma_t * gamma_t * diff * diff
        })
        .sum();
    let cadr_se_cents = var_num.max(0.0).sqrt() / sum_gamma;
    let cadr_ci_low_cents = cadr_ev_cents - Z_95 * cadr_se_cents;
    let cadr_ci_high_cents = cadr_ev_cents + Z_95 * cadr_se_cents;

    let cs =
        anytime_confidence_sequence(&clipped_psi, cs_low_bound, cs_high_bound, CS_DEFAULT_ALPHA);
    let switch_dr_ev_cents = sum_switch / (n as f64);
    let kish_ess = if sum_w2 > 0.0 {
        (sum_w * sum_w) / sum_w2
    } else {
        0.0
    };

    CadrSummary {
        cadr_ev_cents,
        cadr_se_cents,
        cadr_ci_low_cents,
        cadr_ci_high_cents,
        anytime_ci_low_cents: cs.ci_low,
        anytime_ci_high_cents: cs.ci_high,
        switch_dr_ev_cents,
        kish_ess,
        max_weight,
        n,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LoggedBanditEvent;
    use std::f64::consts::PI;

    struct XorShift64 {
        state: u64,
    }

    impl XorShift64 {
        fn new(seed: u64) -> Self {
            Self { state: seed }
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.state;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.state = x;
            x
        }

        fn next_f64(&mut self) -> f64 {
            ((self.next_u64() >> 11) as f64) * (1.0 / ((1_u64 << 53) as f64))
        }
    }

    #[test]
    fn test_ln_gamma_accuracy_and_edge_cases() {
        let mut fact = 1.0_f64;
        for k in 1_usize..=12 {
            if k > 1 {
                fact *= (k - 1) as f64;
            }
            let got = ln_gamma(k as f64);
            let want = fact.ln();
            assert!((got - want).abs() < 1e-12);
        }

        assert!((ln_gamma(0.5) - 0.5 * PI.ln()).abs() < 1e-12);
        // Euler's reflection identity: Gamma(0.25) * Gamma(0.75) = pi / sin(pi / 4).
        let reflection_lhs = ln_gamma(0.25) + ln_gamma(0.75);
        let reflection_rhs = (PI / (0.25 * PI).sin()).ln();
        assert!((reflection_lhs - reflection_rhs).abs() < 1e-12);

        for &bad in &[f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.0, -1.0, -5.0] {
            let res = ln_gamma(bad);
            assert!(res.is_finite());
            assert_eq!(res, 0.0);
        }
    }

    #[test]
    fn test_sequential_srm_evalue_peeking_and_skew() {
        // Clean 30/70 Bernoulli stream with continuous peeking at every step.
        let mut rng = XorShift64::new(0x2026_1229_CAFE_BABE);
        let mut obs = [0_usize; 2];
        let mut last = sequential_srm_evalue(&obs, &[0.3, 0.7], 20.0);
        for _ in 0..500 {
            if rng.next_f64() < 0.3 {
                obs[0] += 1;
            } else {
                obs[1] += 1;
            }
            last = sequential_srm_evalue(&obs, &[0.3, 0.7], 20.0);
            assert!(!last.alert);
            assert!(last.e_value.is_finite() && last.e_value > 0.0);
            assert!((last.log10_e_value - last.e_value.log10()).abs() < 1e-10);
        }
        assert!(last.always_valid_p >= 0.05);

        // Skewed 20/80 Bernoulli stream against expected 30/70 triggers alert strongly.
        let mut skew_rng = XorShift64::new(0x5EED_0020_0080_0001);
        let mut obs_skew = [0_usize; 2];
        for _ in 0..500 {
            if skew_rng.next_f64() < 0.2 {
                obs_skew[0] += 1;
            } else {
                obs_skew[1] += 1;
            }
        }
        let skewed = sequential_srm_evalue(&obs_skew, &[0.3, 0.7], 20.0);
        assert!(skewed.alert);
        assert!(skewed.e_value > 100.0);
        assert!(skewed.always_valid_p < 0.01);

        // Unnormalized ratios, invalid configs, and concentration fallback.
        let unnorm = sequential_srm_evalue(&[100, 100, 100], &[1.0, 1.0, 1.0], 0.0);
        assert_eq!(unnorm.concentration, 20.0);
        assert!(!unnorm.alert);
        assert!(unnorm.always_valid_p >= 0.99);

        let mismatch = sequential_srm_evalue(&[10, 20], &[0.5, 0.25, 0.25], f64::NAN);
        assert_eq!(mismatch.e_value, 1.0);
        assert_eq!(mismatch.log10_e_value, 0.0);
        assert_eq!(mismatch.always_valid_p, 1.0);
        assert_eq!(mismatch.concentration, 20.0);
        assert!(!mismatch.alert);

        let impossible = sequential_srm_evalue(&[5, 25], &[0.0, 1.0], 20.0);
        assert!(impossible.alert);
        assert!(impossible.e_value > 1e100);
        assert!(impossible.always_valid_p < 1e-100);

        let zero_unobs = sequential_srm_evalue(&[0, 30], &[0.0, 1.0], 20.0);
        assert!(!zero_unobs.alert);
        assert!((zero_unobs.e_value - 1.0).abs() < 1e-12);
    }

    #[test]
    fn test_anytime_confidence_sequence_covers_all_prefixes() {
        let mut rng = XorShift64::new(0xC0FF_EE00_0000_0300);
        let mut stream = Vec::with_capacity(500);
        for _ in 0..500 {
            stream.push(if rng.next_f64() < 0.3 { 1.0 } else { 0.0 });
        }

        for n in 1_usize..=500 {
            let cs = anytime_confidence_sequence(&stream[..n], 0.0, 1.0, 0.05);
            assert_eq!(cs.n, n);
            assert!(cs.ci_low <= cs.mean && cs.mean <= cs.ci_high);
            assert!(cs.ci_low <= 0.3 && 0.3 <= cs.ci_high);
        }

        let empty = anytime_confidence_sequence(&[], 0.0, 1.0, 0.05);
        assert_eq!(empty.n, 0);
        assert_eq!(empty.ci_low, 0.0);
        assert_eq!(empty.ci_high, 1.0);

        let bad_bounds = anytime_confidence_sequence(&[1.0, 3.0, f64::NAN], 5.0, 2.0, 0.05);
        assert_eq!(bad_bounds.n, 2);
        assert!((bad_bounds.mean - 2.0).abs() < 1e-12);
    }

    #[test]
    fn test_evaluate_policy_cadr_recovers_value_under_adaptive_logging() {
        let empty = evaluate_policy_cadr(&[], &[0, 1, 2], |_, _| 1.0 / 3.0, 1_000.0);
        assert_eq!(empty.n, 0);
        assert_eq!(empty.cadr_ev_cents, 0.0);

        let no_arms = evaluate_policy_cadr(
            &[LoggedBanditEvent {
                context_id: "s0".to_string(),
                arm_id: 0,
                propensity_score: 0.5,
                reward_cents: 100.0,
            }],
            &[],
            |_, _| 0.5,
            1_000.0,
        );
        assert_eq!(no_arms.n, 0);

        let non_finite = evaluate_policy_cadr(
            &[
                LoggedBanditEvent {
                    context_id: "s0".to_string(),
                    arm_id: 0,
                    propensity_score: 0.5,
                    reward_cents: f64::NAN,
                },
                LoggedBanditEvent {
                    context_id: "s0".to_string(),
                    arm_id: 1,
                    propensity_score: f64::INFINITY,
                    reward_cents: 500.0,
                },
            ],
            &[0, 1],
            |_, _| 0.5,
            1_000.0,
        );
        assert_eq!(non_finite.n, 0);

        // Adaptive Thompson-like logging across 2 contexts and 3 arms.
        let arms = [0_i64, 1, 2];
        let cap = 1_000.0;
        let true_rate = |ctx: &str, arm: i64| -> f64 {
            match (ctx, arm) {
                ("s0", 0) => 0.10,
                ("s0", 1) => 0.35,
                ("s0", 2) => 0.15,
                ("s1", 0) => 0.25,
                ("s1", 1) => 0.12,
                ("s1", 2) => 0.38,
                _ => 0.0,
            }
        };
        let target_prob = |ctx: &str, arm: i64| -> f64 {
            if ctx == "s0" {
                if arm == 1 {
                    0.85
                } else {
                    0.075
                }
            } else if arm == 2 {
                0.85
            } else {
                0.075
            }
        };

        let mut true_val = 0.0;
        for ctx in ["s0", "s1"] {
            for &arm in &arms {
                true_val += 0.5 * target_prob(ctx, arm) * true_rate(ctx, arm) * cap;
            }
        }

        let mut rng = XorShift64::new(0xCA02_DA7A_2026_0001);
        let mut ab = [[(1.0_f64, 1.0_f64); 3]; 2];
        let mut events = Vec::with_capacity(2_000);
        for _ in 0..2_000 {
            let ctx_idx = usize::from(rng.next_f64() >= 0.5);
            let ctx = if ctx_idx == 0 { "s0" } else { "s1" };
            let mut exp_scores = [0.0_f64; 3];
            let mut score_sum = 0.0;
            for arm_idx in 0..3 {
                let (alpha, beta) = ab[ctx_idx][arm_idx];
                let s = (8.0 * (alpha / (alpha + beta))).exp();
                exp_scores[arm_idx] = s;
                score_sum += s;
            }
            let mut raw = [0.0_f64; 3];
            let mut raw_sum = 0.0;
            for arm_idx in 0..3 {
                let p = (exp_scores[arm_idx] / score_sum).max(0.08);
                raw[arm_idx] = p;
                raw_sum += p;
            }
            let probs = [raw[0] / raw_sum, raw[1] / raw_sum, raw[2] / raw_sum];
            let u = rng.next_f64();
            let chosen_idx = if u <= probs[0] {
                0
            } else if u <= probs[0] + probs[1] {
                1
            } else {
                2
            };
            let arm_id = arms[chosen_idx];
            let rew = if rng.next_f64() < true_rate(ctx, arm_id) {
                cap
            } else {
                0.0
            };
            events.push(LoggedBanditEvent {
                context_id: ctx.to_string(),
                arm_id,
                propensity_score: probs[chosen_idx],
                reward_cents: rew,
            });
            if rew > 0.0 {
                ab[ctx_idx][chosen_idx].0 += 1.0;
            } else {
                ab[ctx_idx][chosen_idx].1 += 1.0;
            }
        }

        let summary = evaluate_policy_cadr(&events, &arms, target_prob, cap);
        assert_eq!(summary.n, 2_000);
        assert!(summary.cadr_se_cents.is_finite() && summary.cadr_se_cents > 0.0);
        assert!((summary.cadr_ev_cents - true_val).abs() < 35.0);
        assert!(summary.cadr_ci_low_cents <= true_val && true_val <= summary.cadr_ci_high_cents);
        assert!(
            summary.anytime_ci_low_cents <= true_val && true_val <= summary.anytime_ci_high_cents
        );
        assert!((summary.switch_dr_ev_cents - true_val).abs() < 35.0);
        assert!(summary.kish_ess > 500.0);
        assert!(summary.max_weight <= 10.0);
    }

    #[test]
    fn test_anytime_type_i_error_bound_under_sequential_peeking() {
        let mut rng = XorShift64::new(0x1337_F00D_2026_DEAD);
        let alpha = 0.05;
        let mut total_checks = 0;
        let mut coverage_success = 0;

        for _stream_idx in 0..50 {
            let mut stream = Vec::with_capacity(200);
            for _ in 0..200 {
                stream.push(if rng.next_f64() < 0.5 { 1.0 } else { 0.0 });
            }
            for n in 10..=200 {
                let cs = anytime_confidence_sequence(&stream[..n], 0.0, 1.0, alpha);
                total_checks += 1;
                if cs.ci_low <= 0.5 && 0.5 <= cs.ci_high {
                    coverage_success += 1;
                }
            }
        }
        let coverage_rate = (coverage_success as f64) / (total_checks as f64);
        assert!(
            coverage_rate >= 0.93,
            "Anytime coverage rate {coverage_rate} below 0.93 across {total_checks} checks"
        );
    }
}
