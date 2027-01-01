//! Pure-Rust L2-regularized logistic regression trainer and deterministic K-fold calibration evaluator.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone)]
pub struct SparseExample {
    pub features: Vec<usize>,
    pub label: bool,
    pub weight: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalibrationMetrics {
    pub sample_n: usize,
    pub positives: usize,
    pub base_rate: f64,
    pub roc_auc: f64,
    pub brier_score: f64,
    pub log_loss: f64,
    pub ece: f64,
    pub brier_skill_score: f64,
    pub method: String,
}

impl CalibrationMetrics {
    pub fn cold_start(sample_n: usize, positives: usize, base_rate: f64) -> Self {
        let base_rate = if base_rate.is_finite() {
            base_rate.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let p = base_rate.clamp(1e-6, 1.0 - 1e-6);
        Self {
            sample_n,
            positives,
            base_rate,
            roc_auc: 0.5,
            brier_score: base_rate * (1.0 - base_rate),
            log_loss: -(p * p.ln() + (1.0 - p) * (1.0 - p).ln()),
            ece: 0.0,
            brier_skill_score: 0.0,
            method: "prior_fallback".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogisticModel {
    pub n_features: usize,
    pub intercept: f64,
    pub weights: Vec<f64>,
    pub l2_lambda: f64,
    pub trained_n: usize,
}

/// Candidate L2 penalties evaluated via 5-fold stratified CV in `train_auto_calibrated`.
pub const AUTO_CALIBRATED_LAMBDA_GRID: [f64; 4] = [0.5, 1.5, 4.0, 10.0];
const DEFAULT_AUTO_LAMBDA: f64 = 1.5;
const TEMP_MIN: f64 = 0.5;
const TEMP_MAX: f64 = 2.5;
const BIAS_MIN: f64 = -1.5;
const BIAS_MAX: f64 = 1.5;

fn safe_temperature_value(temperature: f64) -> f64 {
    if temperature.is_finite() && temperature > 0.0 {
        temperature.clamp(TEMP_MIN, TEMP_MAX)
    } else {
        1.0
    }
}

fn safe_bias_value(bias: f64) -> f64 {
    if bias.is_finite() {
        bias.clamp(BIAS_MIN, BIAS_MAX)
    } else {
        0.0
    }
}

/// L2 logistic model with CV-selected regularization and 2D Newton Platt calibration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalibratedLogisticModel {
    pub model: LogisticModel,
    pub selected_lambda: f64,
    pub temperature: f64,
    #[serde(default)]
    pub calibration_bias: f64,
    pub calibration: CalibrationMetrics,
}

impl CalibratedLogisticModel {
    pub fn safe_temperature(&self) -> f64 {
        safe_temperature_value(self.temperature)
    }

    pub fn safe_bias(&self) -> f64 {
        safe_bias_value(self.calibration_bias)
    }

    /// Platt-calibrated logit `linear_score(features) / T + calibration_bias`.
    pub fn calibrated_logit(&self, features: &[usize]) -> f64 {
        self.model.linear_score(features) / self.safe_temperature() + self.safe_bias()
    }

    /// Platt-calibrated probability `sigmoid(linear_score(features) / T + calibration_bias)`.
    pub fn predict_proba(&self, features: &[usize]) -> f64 {
        sigmoid(self.calibrated_logit(features))
    }

    /// Per-feature calibrated log-odds contribution `(feature_idx, delta_logit / T)`.
    pub fn contributions(&self, features: &[usize]) -> Vec<(usize, f64)> {
        let t = self.safe_temperature();
        self.model
            .contributions(features)
            .into_iter()
            .map(|(f, w)| (f, w / t))
            .collect()
    }
}

/// Laplace-approximated predictive summary including MacKay-moderated mean and 95% CI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PredictiveInterval {
    pub mean: f64,
    pub marginal_mean: f64,
    pub logit_mean: f64,
    pub logit_std: f64,
    pub ci_low: f64,
    pub ci_high: f64,
}

/// Calibrated L2 logistic model augmented with a Laplace Hessian Cholesky factor (or diagonal sqrt fallback).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaplaceLogisticModel {
    pub calibrated: CalibratedLogisticModel,
    #[serde(default)]
    pub chol_l: Vec<f64>,
    #[serde(default)]
    pub dim: usize,
    #[serde(default)]
    pub is_diagonal: bool,
}

pub fn sigmoid(x: f64) -> f64 {
    if x.is_nan() {
        return 0.5;
    }
    if !x.is_finite() {
        return if x.is_sign_positive() { 1.0 } else { 0.0 };
    }
    if x >= 0.0 {
        let z = (-x).exp();
        1.0 / (1.0 + z)
    } else {
        let z = x.exp();
        z / (1.0 + z)
    }
}

pub fn logit(p: f64) -> f64 {
    if !p.is_finite() {
        return 0.0;
    }
    let pc = p.clamp(1e-6, 1.0 - 1e-6);
    (pc / (1.0 - pc)).ln()
}

#[inline(never)]
fn cholesky_factor_lower(dim: usize, a: &[f64], l: &mut [f64]) -> bool {
    let Some(mat_len) = dim.checked_mul(dim) else {
        return false;
    };
    if dim == 0 || a.len() != mat_len || l.len() != mat_len {
        return false;
    }
    let mut inv_diag = [0.0_f64; 130];
    for i in 0..dim {
        let Some(row_offset) = i.checked_mul(dim) else {
            return false;
        };
        let (prev_rows, rest) = l.split_at_mut(row_offset);
        let Some(row_l_i) = rest.get_mut(..dim) else {
            return false;
        };
        let Some(row_a_i) = a.get(row_offset..row_offset + dim) else {
            return false;
        };
        for j in 0..i {
            let Some(j_offset) = j.checked_mul(dim) else {
                return false;
            };
            let Some(row_l_j) = prev_rows.get(j_offset..j_offset + dim) else {
                return false;
            };
            let (Some(a_ij), Some(l_jj), Some(li_prefix), Some(lj_prefix)) = (
                row_a_i.get(j).copied(),
                row_l_j.get(j).copied(),
                row_l_i.get(..j),
                row_l_j.get(..j),
            ) else {
                return false;
            };
            let Some(inv_l_jj) = inv_diag
                .get(j)
                .copied()
                .filter(|&v| v > 0.0 && v.is_finite())
                .or_else(|| {
                    if l_jj.is_finite() && l_jj > 1e-12 {
                        Some(1.0 / l_jj)
                    } else {
                        None
                    }
                })
            else {
                return false;
            };
            let dot: f64 = li_prefix
                .iter()
                .zip(lj_prefix.iter())
                .map(|(&lik, &ljk)| lik * ljk)
                .sum();
            let val = (a_ij - dot) * inv_l_jj;
            if !val.is_finite() {
                return false;
            }
            if let Some(l_ij_slot) = row_l_i.get_mut(j) {
                *l_ij_slot = val;
            }
        }
        let (Some(a_ii), Some(li_prefix)) = (row_a_i.get(i).copied(), row_l_i.get(..i)) else {
            return false;
        };
        let diag_dot: f64 = li_prefix.iter().map(|&lik| lik * lik).sum();
        let sum = a_ii - diag_dot;
        if !sum.is_finite() || sum <= 1e-12 {
            return false;
        }
        let l_ii = sum.sqrt();
        if let Some(l_ii_slot) = row_l_i.get_mut(i) {
            *l_ii_slot = l_ii;
        }
        if let Some(inv_slot) = inv_diag.get_mut(i) {
            let inv = 1.0 / l_ii;
            *inv_slot = if inv.is_finite() { inv } else { 0.0 };
        }
    }
    true
}

/// Panic-free pure-Rust Cholesky solver for SPD linear system `A x = b` (`dim x dim`).
/// Reads only the lower triangle of `a` (`row >= col`) and reuses caller-provided
/// scratch buffers `l` (`dim * dim`), `y` (`dim`), and `x` (`dim`).
pub fn cholesky_solve_in_place(
    dim: usize,
    a: &[f64],
    b: &[f64],
    l: &mut [f64],
    y: &mut [f64],
    x: &mut [f64],
) -> bool {
    if b.len() != dim || y.len() != dim || x.len() != dim || !cholesky_factor_lower(dim, a, l) {
        return false;
    }

    // Forward substitution: L y = b
    for i in 0..dim {
        let Some(row_l_i) = l.get(i * dim..(i + 1) * dim) else {
            return false;
        };
        let (Some(b_i), Some(l_ii), Some(li_prefix), Some(y_prefix)) = (
            b.get(i).copied(),
            row_l_i.get(i).copied(),
            row_l_i.get(..i),
            y.get(..i),
        ) else {
            return false;
        };
        if !l_ii.is_finite() || l_ii <= 1e-12 {
            return false;
        }
        let dot: f64 = li_prefix
            .iter()
            .zip(y_prefix.iter())
            .map(|(&lik, &yk)| lik * yk)
            .sum();
        let val = (b_i - dot) / l_ii;
        if !val.is_finite() {
            return false;
        }
        if let Some(slot) = y.get_mut(i) {
            *slot = val;
        }
    }

    // Back substitution: L^T x = y
    for i in (0..dim).rev() {
        let mut sum = y.get(i).copied().unwrap_or(0.0);
        for k in (i + 1)..dim {
            if let (Some(&l_ki), Some(&x_k)) = (l.get(k * dim + i), x.get(k)) {
                sum -= l_ki * x_k;
            }
        }
        let Some(l_ii) = l.get(i * dim + i).copied() else {
            return false;
        };
        if !l_ii.is_finite() || l_ii <= 1e-12 {
            return false;
        }
        let val = sum / l_ii;
        if !val.is_finite() {
            return false;
        }
        if let Some(slot) = x.get_mut(i) {
            *slot = val;
        }
    }
    true
}

fn safe_base_rate(pos_w: f64, total_w: f64, examples: &[&SparseExample]) -> f64 {
    if pos_w.is_finite() && total_w.is_finite() {
        let raw = (pos_w + 1.0) / (total_w + 2.0);
        if raw.is_finite() {
            return raw.clamp(1e-4, 1.0 - 1e-4);
        }
    }
    let pos_n = examples.iter().filter(|ex| ex.label).count() as f64;
    let total_n = examples.len() as f64;
    ((pos_n + 1.0) / (total_n + 2.0)).clamp(1e-4, 1.0 - 1e-4)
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

fn assemble_irls_system(
    n_features: usize,
    examples: &[&SparseExample],
    theta: &[f64],
    lambda: f64,
    grad: &mut [f64],
    hess: &mut [f64],
    valid_idx: &mut Vec<usize>,
) -> f64 {
    let dim = n_features + 1;
    grad.fill(0.0);
    hess.fill(0.0);
    let b0 = theta.first().copied().unwrap_or(0.0);
    let mut loss = 0.0_f64;

    for &ex in examples {
        let w = if ex.weight.is_finite() && ex.weight > 0.0 {
            ex.weight
        } else {
            1.0
        };
        let mut z = b0;
        valid_idx.clear();
        for &f in &ex.features {
            if f < n_features {
                let idx = f + 1;
                if let Some(&wj) = theta.get(idx) {
                    z += wj;
                }
                valid_idx.push(idx);
            }
        }
        let (p, log1p_exp) = if z >= 0.0 {
            let e = (-z).exp();
            (1.0 / (1.0 + e), z + e.ln_1p())
        } else {
            let e = z.exp();
            (e / (1.0 + e), e.ln_1p())
        };
        let y = if ex.label { 1.0 } else { 0.0 };
        loss += w * (log1p_exp - y * z);
        let r = w * (p - y);
        let v = w * (p * (1.0 - p)).max(1e-6);

        if let Some(g0) = grad.first_mut() {
            *g0 += r;
        }
        if let Some(h00) = hess.first_mut() {
            *h00 += v;
        }
        match valid_idx.as_slice() {
            [] => {}
            &[ia] => {
                if let Some(ga) = grad.get_mut(ia) {
                    *ga += r;
                }
                if let Some(row_offset) = ia.checked_mul(dim) {
                    if let Some(row_h) = hess.get_mut(row_offset..row_offset + dim) {
                        if let Some(ha0) = row_h.first_mut() {
                            *ha0 += v;
                        }
                        if let Some(haa) = row_h.get_mut(ia) {
                            *haa += v;
                        }
                    }
                }
            }
            &[a, b] => {
                if a == b {
                    if let Some(ga) = grad.get_mut(a) {
                        *ga += 2.0 * r;
                    }
                    if let Some(row_offset) = a.checked_mul(dim) {
                        if let Some(row_h) = hess.get_mut(row_offset..row_offset + dim) {
                            if let Some(ha0) = row_h.first_mut() {
                                *ha0 += 2.0 * v;
                            }
                            if let Some(haa) = row_h.get_mut(a) {
                                *haa += 4.0 * v;
                            }
                        }
                    }
                } else {
                    let (hi, lo) = if a > b { (a, b) } else { (b, a) };
                    if let Some(g_hi) = grad.get_mut(hi) {
                        *g_hi += r;
                    }
                    if let Some(g_lo) = grad.get_mut(lo) {
                        *g_lo += r;
                    }
                    if let Some(row_offset) = hi.checked_mul(dim) {
                        if let Some(row_h) = hess.get_mut(row_offset..row_offset + dim) {
                            if let Some(h0) = row_h.first_mut() {
                                *h0 += v;
                            }
                            if let Some(h_hi) = row_h.get_mut(hi) {
                                *h_hi += v;
                            }
                            if let Some(h_lo) = row_h.get_mut(lo) {
                                *h_lo += v;
                            }
                        }
                    }
                    if let Some(row_offset) = lo.checked_mul(dim) {
                        if let Some(row_h) = hess.get_mut(row_offset..row_offset + dim) {
                            if let Some(h0) = row_h.first_mut() {
                                *h0 += v;
                            }
                            if let Some(h_lo) = row_h.get_mut(lo) {
                                *h_lo += v;
                            }
                        }
                    }
                }
            }
            _ => {
                valid_idx.sort_unstable_by(|a, b| b.cmp(a));
                for (a_pos, &ia) in valid_idx.iter().enumerate() {
                    if let Some(ga) = grad.get_mut(ia) {
                        *ga += r;
                    }
                    let Some(row_offset) = ia.checked_mul(dim) else {
                        continue;
                    };
                    let Some(row_h) = hess.get_mut(row_offset..row_offset + dim) else {
                        continue;
                    };
                    if let Some(ha0) = row_h.first_mut() {
                        *ha0 += v;
                    }
                    if let Some(haa) = row_h.get_mut(ia) {
                        *haa += v;
                    }
                    // valid_idx is descending so every ib <= ia writes into the lower triangle of row ia.
                    if let Some(tail) = valid_idx.get(a_pos + 1..) {
                        for &ib in tail {
                            let contrib = if ia == ib { 2.0 * v } else { v };
                            if let Some(hab) = row_h.get_mut(ib) {
                                *hab += contrib;
                            }
                        }
                    }
                }
            }
        }
    }

    // Tiny ridge on intercept (1e-9) + exact L2 penalty on feature weights for guaranteed SPD.
    if let Some(h00) = hess.first_mut() {
        *h00 += 1e-9;
    }
    for j in 1..dim {
        let wj = theta.get(j).copied().unwrap_or(0.0);
        loss += 0.5 * lambda * wj * wj;
        if let Some(gj) = grad.get_mut(j) {
            *gj += lambda * wj;
        }
        if let Some(hjj) = hess.get_mut(j * dim + j) {
            *hjj += lambda;
        }
    }
    loss
}

fn diagonal_hessian_sqrt(
    n_features: usize,
    examples: &[&SparseExample],
    model: &LogisticModel,
    lambda: f64,
) -> Vec<f64> {
    let dim = n_features + 1;
    let mut diag = vec![0.0_f64; dim];
    for slot in diag.iter_mut().skip(1) {
        *slot = lambda;
    }
    let mut counts: Vec<(usize, usize)> = Vec::new();
    for &ex in examples {
        let w = if ex.weight.is_finite() && ex.weight > 0.0 {
            ex.weight
        } else {
            1.0
        };
        let p = sigmoid(model.linear_score(&ex.features));
        let v = w * p * (1.0 - p);
        if !v.is_finite() || v <= 0.0 {
            continue;
        }
        if let Some(d0) = diag.first_mut() {
            *d0 += v;
        }
        counts.clear();
        for &f in &ex.features {
            if f >= n_features {
                continue;
            }
            if let Some((_, c)) = counts.iter_mut().find(|(feat, _)| *feat == f) {
                *c += 1;
            } else {
                counts.push((f, 1));
            }
        }
        for &(f, c) in &counts {
            let cf = c as f64;
            if let Some(slot) = diag.get_mut(f + 1) {
                *slot += v * cf * cf;
            }
        }
    }
    if let Some(d0) = diag.first_mut() {
        if d0.is_nan() || *d0 < 1e-6 {
            *d0 = 1e-6;
        } else if !d0.is_finite() {
            *d0 = 1e12;
        }
    }
    for slot in &mut diag {
        if slot.is_nan() || *slot < 0.0 {
            *slot = lambda;
        } else if !slot.is_finite() {
            *slot = 1e12;
        }
        *slot = slot.sqrt();
    }
    diag
}

struct IrlsScratch {
    theta: Vec<f64>,
    grad: Vec<f64>,
    hess: Vec<f64>,
    next_grad: Vec<f64>,
    next_hess: Vec<f64>,
    chol_l: Vec<f64>,
    chol_y: Vec<f64>,
    delta: Vec<f64>,
    cand: Vec<f64>,
    valid_idx: Vec<usize>,
}

impl IrlsScratch {
    fn new(dim: usize) -> Self {
        let mat = dim.saturating_mul(dim);
        Self {
            theta: vec![0.0_f64; dim],
            grad: vec![0.0_f64; dim],
            hess: vec![0.0_f64; mat],
            next_grad: vec![0.0_f64; dim],
            next_hess: vec![0.0_f64; mat],
            chol_l: vec![0.0_f64; mat],
            chol_y: vec![0.0_f64; dim],
            delta: vec![0.0_f64; dim],
            cand: vec![0.0_f64; dim],
            valid_idx: Vec::with_capacity(16),
        }
    }
}

fn theta_linear_score(theta: &[f64], features: &[usize]) -> f64 {
    let mut z = theta.first().copied().unwrap_or(0.0);
    for &f in features {
        if let Some(&w) = theta.get(f + 1) {
            z += w;
        }
    }
    z
}

fn forward_solve_chol_var(dim: usize, chol_l: &[f64], v: &mut [f64]) -> f64 {
    let mut var = 0.0_f64;
    for i in 0..dim {
        let Some(row_l_i) = chol_l.get(i * dim..(i + 1) * dim) else {
            return 0.0;
        };
        let (Some(v_i), Some(l_ii), Some(li_prefix), Some(v_prefix)) = (
            v.get(i).copied(),
            row_l_i.get(i).copied(),
            row_l_i.get(..i),
            v.get(..i),
        ) else {
            return 0.0;
        };
        if !l_ii.is_finite() || l_ii <= 1e-12 {
            return 0.0;
        }
        let dot: f64 = li_prefix
            .iter()
            .zip(v_prefix.iter())
            .map(|(&lik, &vk)| lik * vk)
            .sum();
        let vi = (v_i - dot) / l_ii;
        if !vi.is_finite() {
            return 0.0;
        }
        if let Some(slot) = v.get_mut(i) {
            *slot = vi;
        }
        var += vi * vi;
    }
    if var.is_finite() && var >= 0.0 {
        var
    } else {
        0.0
    }
}

fn score_with_weights_and_bias(
    weights: &[f64],
    features: &[usize],
    temperature: f64,
    bias: f64,
) -> f64 {
    let Some(&intercept) = weights.first() else {
        return 0.5;
    };
    let max_feat = weights.len().saturating_sub(1);
    let mut z = if intercept.is_finite() {
        intercept
    } else {
        0.0
    };
    if max_feat <= 128 {
        let mut seen = [false; 129];
        for &f in features {
            if f < max_feat {
                let idx = f + 1;
                if let Some(flag) = seen.get_mut(idx) {
                    if !*flag {
                        *flag = true;
                        if let Some(&w) = weights.get(idx) {
                            if w.is_finite() {
                                z += w;
                            }
                        }
                    }
                }
            }
        }
    } else {
        let active = dedup_active_indices(features, max_feat);
        for &idx in active.iter().skip(1) {
            if let Some(&w) = weights.get(idx) {
                if w.is_finite() {
                    z += w;
                }
            }
        }
    }
    sigmoid(z / safe_temperature_value(temperature) + safe_bias_value(bias))
}

impl LogisticModel {
    /// Train an L2-regularized binary logistic model:
    /// - Exact damped Newton-Raphson (IRLS + pure-Rust Cholesky) for `n_features <= 128`:
    ///   quadratic convergence to machine-precision K.K.T. stationarity (~6 passes), immune to one-hot collinearity.
    /// - Sparse O(passes * nnz) cyclic coordinate descent for `n_features > 128`.
    pub fn train(
        n_features: usize,
        examples: &[SparseExample],
        l2_lambda: f64,
        max_passes: usize,
    ) -> Self {
        let refs: Vec<&SparseExample> = examples.iter().collect();
        Self::train_refs(n_features, &refs, l2_lambda, max_passes)
    }

    fn train_refs(
        n_features: usize,
        examples: &[&SparseExample],
        l2_lambda: f64,
        max_passes: usize,
    ) -> Self {
        let lambda = if l2_lambda.is_finite() && l2_lambda > 0.0 {
            l2_lambda
        } else {
            1.0
        };
        if examples.is_empty() {
            return Self {
                n_features,
                intercept: 0.0,
                weights: vec![0.0_f64; n_features],
                l2_lambda: lambda,
                trained_n: 0,
            };
        }

        if n_features <= 128 {
            return Self::train_irls_cholesky(
                n_features,
                examples,
                lambda,
                max_passes.clamp(1, 30),
            );
        }
        Self::train_coordinate_descent(n_features, examples, lambda, max_passes.clamp(1, 300))
    }

    fn train_irls_cholesky(
        n_features: usize,
        examples: &[&SparseExample],
        lambda: f64,
        max_iters: usize,
    ) -> Self {
        let mut sc = IrlsScratch::new(n_features + 1);
        Self::train_irls_into_scratch(
            n_features, examples, lambda, max_iters, false, None, 1e-8, &mut sc,
        );
        let intercept = sc.theta.first().copied().unwrap_or(0.0);
        let weights = sc.theta.into_iter().skip(1).collect();
        Self {
            n_features,
            intercept,
            weights,
            l2_lambda: lambda,
            trained_n: examples.len(),
        }
    }

    fn train_irls_cholesky_laplace_with_scratch(
        n_features: usize,
        examples: &[&SparseExample],
        lambda: f64,
        max_iters: usize,
        scratch: Option<&mut IrlsScratch>,
    ) -> (Self, Vec<f64>) {
        if let Some(sc) = scratch {
            let laplace_ok = Self::train_irls_into_scratch(
                n_features, examples, lambda, max_iters, true, None, 1e-8, sc,
            );
            let intercept = sc.theta.first().copied().unwrap_or(0.0);
            let weights = sc.theta.iter().skip(1).copied().collect();
            let final_chol = if laplace_ok {
                sc.chol_l.clone()
            } else {
                Vec::new()
            };
            (
                Self {
                    n_features,
                    intercept,
                    weights,
                    l2_lambda: lambda,
                    trained_n: examples.len(),
                },
                final_chol,
            )
        } else {
            let mut sc = IrlsScratch::new(n_features + 1);
            let laplace_ok = Self::train_irls_into_scratch(
                n_features, examples, lambda, max_iters, true, None, 1e-8, &mut sc,
            );
            let intercept = sc.theta.first().copied().unwrap_or(0.0);
            let weights = sc.theta.into_iter().skip(1).collect();
            let final_chol = if laplace_ok { sc.chol_l } else { Vec::new() };
            (
                Self {
                    n_features,
                    intercept,
                    weights,
                    l2_lambda: lambda,
                    trained_n: examples.len(),
                },
                final_chol,
            )
        }
    }

    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn train_irls_into_scratch(
        n_features: usize,
        examples: &[&SparseExample],
        lambda: f64,
        max_iters: usize,
        compute_final_laplace: bool,
        init_theta: Option<&[f64]>,
        tol: f64,
        scratch: &mut IrlsScratch,
    ) -> bool {
        let dim = n_features + 1; // index 0 = unregularized intercept, 1..=n_features = L2 weights
        let IrlsScratch {
            theta,
            grad,
            hess,
            next_grad,
            next_hess,
            chol_l,
            chol_y,
            delta,
            cand,
            valid_idx,
        } = scratch;

        if examples.is_empty() {
            theta.fill(0.0);
            return false;
        }

        if let Some(init) = init_theta.filter(|t| t.len() == dim) {
            for (slot, &val) in theta.iter_mut().zip(init.iter()) {
                *slot = if val.is_finite() {
                    val.clamp(-10.0, 10.0)
                } else {
                    0.0
                };
            }
        } else {
            let mut total_w = 0.0_f64;
            let mut pos_w = 0.0_f64;
            for &ex in examples {
                let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                    ex.weight
                } else {
                    1.0
                };
                total_w += w;
                if ex.label {
                    pos_w += w;
                }
            }
            let base_p = safe_base_rate(pos_w, total_w, examples);
            theta.fill(0.0);
            if let Some(slot) = theta.first_mut() {
                *slot = logit(base_p);
            }
        }

        let objective = |th: &[f64]| -> f64 {
            let b0 = th.first().copied().unwrap_or(0.0);
            let mut loss = 0.0_f64;
            for &ex in examples {
                let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                    ex.weight
                } else {
                    1.0
                };
                let mut z = b0;
                for &f in &ex.features {
                    if let Some(&wj) = th.get(f + 1) {
                        z += wj;
                    }
                }
                // Numerically stable log(1 + exp(z)) - y*z
                let log1p_exp = if z > 0.0 {
                    z + (-z).exp().ln_1p()
                } else {
                    z.exp().ln_1p()
                };
                let y = if ex.label { 1.0 } else { 0.0 };
                loss += w * (log1p_exp - y * z);
            }
            for wj in th.iter().skip(1) {
                loss += 0.5 * lambda * wj * wj;
            }
            loss
        };

        let mut cur_obj =
            assemble_irls_system(n_features, examples, theta, lambda, grad, hess, valid_idx);
        let mut hess_matches_theta = true;
        let mut chol_matches_theta = false;

        for _ in 0..max_iters {
            if !hess_matches_theta {
                cur_obj = assemble_irls_system(
                    n_features, examples, theta, lambda, grad, hess, valid_idx,
                );
                hess_matches_theta = true;
                chol_matches_theta = false;
            }

            if grad.iter().any(|g| !g.is_finite()) {
                break;
            }
            let grad_inf = grad.iter().map(|g| g.abs()).fold(0.0_f64, f64::max);
            if grad_inf < tol {
                break;
            }

            if !cholesky_solve_in_place(dim, hess, grad, chol_l, chol_y, delta) {
                break;
            }
            chol_matches_theta = true;

            // Fast path: evaluate step = 1.0 with full IRLS assembly so an accepted full Newton
            // step reuses `next_grad` and `next_hess` on the next iteration (halving exp/ln_1p passes).
            for ((slot, &th), &dj) in cand.iter_mut().zip(theta.iter()).zip(delta.iter()) {
                *slot = (th - dj).clamp(-10.0, 10.0);
            }
            let full_obj = assemble_irls_system(
                n_features, examples, cand, lambda, next_grad, next_hess, valid_idx,
            );

            let mut step = 1.0_f64;
            let mut accepted = false;
            if full_obj.is_finite() && full_obj <= cur_obj + 1e-12 {
                std::mem::swap(theta, cand);
                std::mem::swap(grad, next_grad);
                std::mem::swap(hess, next_hess);
                cur_obj = full_obj;
                hess_matches_theta = true;
                chol_matches_theta = false;
                accepted = true;
            } else {
                // Rare backtracking fallback: lightweight objective-only halving steps.
                step = 0.5;
                for _ in 0..11 {
                    for ((slot, &th), &dj) in cand.iter_mut().zip(theta.iter()).zip(delta.iter()) {
                        *slot = (th - step * dj).clamp(-10.0, 10.0);
                    }
                    let next_obj = objective(cand);
                    if next_obj.is_finite() && next_obj <= cur_obj + 1e-12 {
                        theta.copy_from_slice(cand);
                        cur_obj = next_obj;
                        hess_matches_theta = false;
                        chol_matches_theta = false;
                        accepted = true;
                        break;
                    }
                    step *= 0.5;
                }
            }

            if !accepted {
                break;
            }
            if delta.iter().any(|d| !d.is_finite()) {
                break;
            }
            let step_inf = delta
                .iter()
                .map(|d| (step * d).abs())
                .fold(0.0_f64, f64::max);
            if step_inf < tol {
                break;
            }
        }

        if compute_final_laplace {
            if !hess_matches_theta {
                assemble_irls_system(n_features, examples, theta, lambda, grad, hess, valid_idx);
            }
            if !chol_matches_theta {
                chol_l.fill(0.0);
                return cholesky_factor_lower(dim, hess, chol_l);
            }
            true
        } else {
            false
        }
    }

    #[inline(never)]
    fn train_coordinate_descent(
        n_features: usize,
        examples: &[&SparseExample],
        lambda: f64,
        max_passes: usize,
    ) -> Self {
        let mut weights = vec![0.0_f64; n_features];
        let mut col_rows: Vec<Vec<usize>> = vec![Vec::new(); n_features];
        let mut total_w = 0.0_f64;
        let mut pos_w = 0.0_f64;
        for (row_idx, &ex) in examples.iter().enumerate() {
            let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                ex.weight
            } else {
                1.0
            };
            total_w += w;
            if ex.label {
                pos_w += w;
            }
            for &feat in &ex.features {
                if let Some(bucket) = col_rows.get_mut(feat) {
                    bucket.push(row_idx);
                }
            }
        }

        let base_p = safe_base_rate(pos_w, total_w, examples);
        let mut intercept = logit(base_p);
        let mut margins = vec![intercept; examples.len()];

        for _ in 0..max_passes {
            let mut max_delta = 0.0_f64;

            for (j, rows) in col_rows.iter().enumerate() {
                if rows.is_empty() {
                    continue;
                }
                let wj = weights.get(j).copied().unwrap_or(0.0);
                let mut g = lambda * wj;
                let mut h = lambda;
                for &i in rows {
                    if let (Some(&ex), Some(&m)) = (examples.get(i), margins.get(i)) {
                        let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                            ex.weight
                        } else {
                            1.0
                        };
                        let p = sigmoid(m);
                        let y = if ex.label { 1.0 } else { 0.0 };
                        g += w * (p - y);
                        h += w * (p * (1.0 - p)).max(1e-4);
                    }
                }
                if !g.is_finite() || !h.is_finite() || h <= 0.0 {
                    continue;
                }
                let step = (g / h).clamp(-1.5, 1.5);
                if step.is_finite() && step.abs() > 1e-12 {
                    if let Some(slot) = weights.get_mut(j) {
                        *slot = (*slot - step).clamp(-8.0, 8.0);
                    }
                    let applied = wj - weights.get(j).copied().unwrap_or(wj);
                    for &i in rows {
                        if let Some(m) = margins.get_mut(i) {
                            *m -= applied;
                        }
                    }
                    max_delta = max_delta.max(applied.abs());
                }
            }

            let mut g0 = 0.0_f64;
            let mut h0 = 1e-6_f64;
            for (i, &ex) in examples.iter().enumerate() {
                let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                    ex.weight
                } else {
                    1.0
                };
                let m = margins.get(i).copied().unwrap_or(intercept);
                let p = sigmoid(m);
                let y = if ex.label { 1.0 } else { 0.0 };
                g0 += w * (p - y);
                h0 += w * (p * (1.0 - p)).max(1e-4);
            }
            if !g0.is_finite() || !h0.is_finite() || h0 <= 0.0 {
                break;
            }
            let step0 = (g0 / h0).clamp(-2.0, 2.0);
            if !step0.is_finite() || !(intercept - step0).is_finite() {
                break;
            }
            intercept -= step0;
            max_delta = max_delta.max(step0.abs());
            for m in &mut margins {
                *m -= step0;
            }

            if max_delta < 1e-6 {
                break;
            }
        }

        Self {
            n_features,
            intercept,
            weights,
            l2_lambda: lambda,
            trained_n: examples.len(),
        }
    }

    pub fn linear_score(&self, features: &[usize]) -> f64 {
        let mut z = self.intercept;
        for &f in features {
            if let Some(&w) = self.weights.get(f) {
                z += w;
            }
        }
        z
    }

    pub fn predict_proba(&self, features: &[usize]) -> f64 {
        sigmoid(self.linear_score(features))
    }

    /// Per-feature log-odds contribution `(feature_idx, delta_logit)` for exact explainability.
    pub fn contributions(&self, features: &[usize]) -> Vec<(usize, f64)> {
        features
            .iter()
            .filter_map(|&f| self.weights.get(f).map(|&w| (f, w)))
            .collect()
    }

    #[inline(never)]
    fn select_auto_calibrated_params_with_folds(
        n_features: usize,
        examples: &[SparseExample],
        lambda_grid: &[f64],
        max_passes: usize,
    ) -> AutoCalibratedSelection {
        let mut grid: Vec<f64> = lambda_grid
            .iter()
            .copied()
            .filter(|&l| l.is_finite() && l > 0.0)
            .collect();
        if grid.is_empty() {
            grid.extend_from_slice(&AUTO_CALIBRATED_LAMBDA_GRID);
        } else {
            crate::stable_sort(&mut grid, &f64::total_cmp);
            let mut deduped: Vec<f64> = Vec::with_capacity(grid.len());
            for l in grid {
                if deduped.last().is_none_or(|&prev| (l - prev).abs() > 1e-12) {
                    deduped.push(l);
                }
            }
            grid = deduped;
        }
        let fallback_lambda = if grid
            .iter()
            .any(|&l| (l - DEFAULT_AUTO_LAMBDA).abs() < 1e-12)
        {
            DEFAULT_AUTO_LAMBDA
        } else {
            grid.get(grid.len() / 2)
                .copied()
                .unwrap_or(DEFAULT_AUTO_LAMBDA)
        };

        let n = examples.len();
        let positives = examples.iter().filter(|e| e.label).count();
        let base_rate = if n > 0 {
            positives as f64 / n as f64
        } else {
            0.0
        };
        if n < 20 || positives < 3 || (n - positives) < 3 {
            return AutoCalibratedSelection {
                selected_lambda: fallback_lambda,
                temperature: 1.0,
                calibration_bias: 0.0,
                calibration: CalibrationMetrics::cold_start(n, positives, base_rate),
                k: 0,
                fold_of: Vec::new(),
                oof_labels: Vec::new(),
                scratch: None,
            };
        }

        let mut scratch = if n_features <= 128 {
            Some(IrlsScratch::new(n_features + 1))
        } else {
            None
        };
        let cv_iters = max_passes.clamp(1, 15);
        let mut train_set: Vec<&SparseExample> = Vec::with_capacity(n);
        let mut test_set: Vec<&SparseExample> = Vec::with_capacity(n / 3 + 1);

        // Stage 1: 3-fold warm-started inner CV for fast lambda selection (skipped for 1-point grid).
        let best_lambda = if grid.len() == 1 {
            grid.first().copied().unwrap_or(fallback_lambda)
        } else {
            let inner_k = 3_usize.min(n);
            let inner_folds = stratified_fold_assignments(examples, inner_k);
            let mut inner_labels: Vec<bool> = Vec::with_capacity(n);
            for fold in 0..inner_k {
                for (ex, &assigned_fold) in examples.iter().zip(inner_folds.iter()) {
                    if assigned_fold == fold {
                        inner_labels.push(ex.label);
                    }
                }
            }

            let n_lambdas = grid.len();
            let mut logits_by_lambda: Vec<Vec<f64>> =
                (0..n_lambdas).map(|_| Vec::with_capacity(n)).collect();
            let mut warm_theta: Vec<f64> = if n_features <= 128 {
                Vec::with_capacity(n_features + 1)
            } else {
                Vec::new()
            };

            for fold in 0..inner_k {
                train_set.clear();
                test_set.clear();
                for (ex, &assigned_fold) in examples.iter().zip(inner_folds.iter()) {
                    if assigned_fold == fold {
                        test_set.push(ex);
                    } else {
                        train_set.push(ex);
                    }
                }
                warm_theta.clear();
                // Walk descending lambda (heaviest regularization first) to warm-start Newton iterations.
                for idx in (0..n_lambdas).rev() {
                    let Some(&lambda) = grid.get(idx) else {
                        continue;
                    };
                    if let Some(sc) = scratch.as_mut() {
                        if !train_set.is_empty() {
                            let init = if warm_theta.is_empty() {
                                None
                            } else {
                                Some(warm_theta.as_slice())
                            };
                            Self::train_irls_into_scratch(
                                n_features, &train_set, lambda, cv_iters, false, init, 1e-4, sc,
                            );
                            warm_theta.clear();
                            warm_theta.extend_from_slice(&sc.theta);
                        } else {
                            sc.theta.fill(0.0);
                        }
                        if let Some(bucket) = logits_by_lambda.get_mut(idx) {
                            for &ex in &test_set {
                                bucket.push(theta_linear_score(&sc.theta, &ex.features));
                            }
                        }
                    } else {
                        let model = Self::train_refs(n_features, &train_set, lambda, max_passes);
                        if let Some(bucket) = logits_by_lambda.get_mut(idx) {
                            for &ex in &test_set {
                                bucket.push(model.linear_score(&ex.features));
                            }
                        }
                    }
                }
            }

            let mut selected = fallback_lambda;
            let mut best_loss = f64::INFINITY;
            // Preserve ascending tie-break order matching sorted grid.
            for (idx, &lambda) in grid.iter().enumerate() {
                if let Some(cur_logits) = logits_by_lambda.get(idx) {
                    let log_loss = mean_log_loss_from_logits(cur_logits, &inner_labels);
                    if log_loss.is_finite() && log_loss < best_loss {
                        best_loss = log_loss;
                        selected = lambda;
                    }
                }
            }
            selected
        };

        // Stage 2: 5-fold stratified OOF on winning lambda for 2D Platt calibration & aux-transfer reuse.
        let k = 5_usize.min(n);
        let fold_of = stratified_fold_assignments(examples, k);
        let mut oof_labels: Vec<bool> = Vec::with_capacity(n);
        let mut best_oof_logits: Vec<(f64, bool)> = Vec::with_capacity(n);

        for fold in 0..k {
            train_set.clear();
            test_set.clear();
            for (ex, &assigned_fold) in examples.iter().zip(fold_of.iter()) {
                if assigned_fold == fold {
                    test_set.push(ex);
                    oof_labels.push(ex.label);
                } else {
                    train_set.push(ex);
                }
            }
            if let Some(sc) = scratch.as_mut() {
                if !train_set.is_empty() {
                    Self::train_irls_into_scratch(
                        n_features,
                        &train_set,
                        best_lambda,
                        cv_iters,
                        false,
                        None,
                        1e-4,
                        sc,
                    );
                } else {
                    sc.theta.fill(0.0);
                }
                for &ex in &test_set {
                    best_oof_logits.push((theta_linear_score(&sc.theta, &ex.features), ex.label));
                }
            } else {
                let model = Self::train_refs(n_features, &train_set, best_lambda, max_passes);
                for &ex in &test_set {
                    best_oof_logits.push((model.linear_score(&ex.features), ex.label));
                }
            }
        }

        let (temperature, calibration_bias) = fit_platt_newton(&best_oof_logits);
        let calibrated_preds = logits_to_preds(&best_oof_logits, temperature, calibration_bias);
        let method = format!("l2_logistic_cv{k}_temp");
        let calibration = evaluate_predictions(&calibrated_preds, &method);

        AutoCalibratedSelection {
            selected_lambda: best_lambda,
            temperature,
            calibration_bias,
            calibration,
            k,
            fold_of,
            oof_labels,
            scratch,
        }
    }

    /// Evaluates a caller-provided L2 penalty grid via 3-fold warm-started stratified CV
    /// (falling back to `AUTO_CALIBRATED_LAMBDA_GRID` if empty or non-positive), fits 2D
    /// damped Newton Platt calibration `sigmoid(z / T + b)` on 5-fold stratified OOF logits
    /// at the selected `lambda`, and trains the final model on all examples.
    pub fn train_auto_calibrated_with_grid(
        n_features: usize,
        examples: &[SparseExample],
        lambda_grid: &[f64],
        max_passes: usize,
    ) -> CalibratedLogisticModel {
        let mut sel = Self::select_auto_calibrated_params_with_folds(
            n_features,
            examples,
            lambda_grid,
            max_passes,
        );
        let model = if let Some(mut sc) = sel.scratch.take() {
            if examples.is_empty() {
                Self {
                    n_features,
                    intercept: 0.0,
                    weights: vec![0.0_f64; n_features],
                    l2_lambda: sel.selected_lambda,
                    trained_n: 0,
                }
            } else {
                let refs: Vec<&SparseExample> = examples.iter().collect();
                Self::train_irls_into_scratch(
                    n_features,
                    &refs,
                    sel.selected_lambda,
                    max_passes.clamp(1, 30),
                    false,
                    None,
                    1e-8,
                    &mut sc,
                );
                let intercept = sc.theta.first().copied().unwrap_or(0.0);
                let weights = sc.theta.into_iter().skip(1).collect();
                Self {
                    n_features,
                    intercept,
                    weights,
                    l2_lambda: sel.selected_lambda,
                    trained_n: examples.len(),
                }
            }
        } else {
            Self::train(n_features, examples, sel.selected_lambda, max_passes)
        };

        CalibratedLogisticModel {
            model,
            selected_lambda: sel.selected_lambda,
            temperature: sel.temperature,
            calibration_bias: sel.calibration_bias,
            calibration: sel.calibration,
        }
    }

    /// Evaluates the 4-point L2 grid `[0.5, 1.5, 4.0, 10.0]` via 3-fold warm-started
    /// stratified CV, selects the `lambda` minimizing OOF log-loss, fits 2D damped Newton
    /// Platt calibration `sigmoid(z / T + b)` (`T in [0.5, 2.5]`, `b in [-1.5, 1.5]`) on
    /// 5-fold stratified OOF logits at the winning `lambda`, and trains the final model.
    pub fn train_auto_calibrated(
        n_features: usize,
        examples: &[SparseExample],
        max_passes: usize,
    ) -> CalibratedLogisticModel {
        Self::train_auto_calibrated_with_grid(
            n_features,
            examples,
            &AUTO_CALIBRATED_LAMBDA_GRID,
            max_passes,
        )
    }
}

struct AutoCalibratedSelection {
    selected_lambda: f64,
    temperature: f64,
    calibration_bias: f64,
    calibration: CalibrationMetrics,
    k: usize,
    fold_of: Vec<usize>,
    oof_labels: Vec<bool>,
    scratch: Option<IrlsScratch>,
}

impl LaplaceLogisticModel {
    /// Trains a Laplace-augmented calibrated L2 logistic model using 3-fold CV `lambda`
    /// selection and 5-fold OOF 2D Newton Platt calibration, then refits once to capture `L`.
    #[inline(never)]
    pub fn train_laplace_auto_calibrated(
        n_features: usize,
        examples: &[SparseExample],
        max_passes: usize,
    ) -> Self {
        let mut sel = LogisticModel::select_auto_calibrated_params_with_folds(
            n_features,
            examples,
            &AUTO_CALIBRATED_LAMBDA_GRID,
            max_passes,
        );
        let refs: Vec<&SparseExample> = examples.iter().collect();
        Self::train_laplace_refs_with_lambda_scratch(
            n_features,
            &refs,
            sel.selected_lambda,
            sel.temperature,
            sel.calibration_bias,
            sel.calibration,
            max_passes,
            sel.scratch.as_mut(),
        )
    }

    /// Trains a Laplace-augmented calibrated model on `primary_examples`, reusing the exact
    /// CV folds to test zero-copy auxiliary transfer from `aux_examples` at the selected lambda.
    #[inline(never)]
    pub fn train_laplace_with_aux_transfer(
        n_features: usize,
        primary_examples: &[SparseExample],
        aux_examples: &[SparseExample],
        max_passes: usize,
    ) -> (Self, bool) {
        let mut sel = LogisticModel::select_auto_calibrated_params_with_folds(
            n_features,
            primary_examples,
            &AUTO_CALIBRATED_LAMBDA_GRID,
            max_passes,
        );

        if aux_examples.len() >= 30
            && primary_examples.len() >= 30
            && sel.k > 0
            && !sel.fold_of.is_empty()
            && sel.calibration.log_loss.is_finite()
        {
            let mut train_set: Vec<&SparseExample> =
                Vec::with_capacity(primary_examples.len() + aux_examples.len());
            let mut test_set: Vec<&SparseExample> =
                Vec::with_capacity(primary_examples.len() / sel.k + 1);
            let mut ips_logits: Vec<f64> = Vec::with_capacity(primary_examples.len());
            let cv_iters = max_passes.clamp(1, 15);

            for fold in 0..sel.k {
                train_set.clear();
                test_set.clear();
                for (ex, &assigned_fold) in primary_examples.iter().zip(sel.fold_of.iter()) {
                    if assigned_fold == fold {
                        test_set.push(ex);
                    } else {
                        train_set.push(ex);
                    }
                }
                train_set.extend(aux_examples.iter());

                if let Some(sc) = sel.scratch.as_mut() {
                    if !train_set.is_empty() {
                        LogisticModel::train_irls_into_scratch(
                            n_features,
                            &train_set,
                            sel.selected_lambda,
                            cv_iters,
                            false,
                            None,
                            1e-4,
                            sc,
                        );
                    } else {
                        sc.theta.fill(0.0);
                    }
                    for &ex in &test_set {
                        ips_logits.push(theta_linear_score(&sc.theta, &ex.features));
                    }
                } else {
                    let model = LogisticModel::train_refs(
                        n_features,
                        &train_set,
                        sel.selected_lambda,
                        max_passes,
                    );
                    for &ex in &test_set {
                        ips_logits.push(model.linear_score(&ex.features));
                    }
                }
            }

            let ips_oof_pairs: Vec<_> = ips_logits.into_iter().zip(sel.oof_labels).collect();
            let (ips_temp, ips_bias) = fit_platt_newton(&ips_oof_pairs);
            let method = format!("l2_logistic_cv{}_temp", sel.k);
            let ips_cal = evaluate_predictions(
                &logits_to_preds(&ips_oof_pairs, ips_temp, ips_bias),
                &method,
            );
            if ips_cal.log_loss.is_finite() && (ips_cal.log_loss + 1e-4 < sel.calibration.log_loss)
            {
                let combined_refs: Vec<&SparseExample> =
                    primary_examples.iter().chain(aux_examples.iter()).collect();
                let ips_laplace = Self::train_laplace_refs_with_lambda_scratch(
                    n_features,
                    &combined_refs,
                    sel.selected_lambda,
                    ips_temp,
                    ips_bias,
                    ips_cal,
                    max_passes,
                    sel.scratch.as_mut(),
                );
                return (ips_laplace, true);
            }
        }

        let primary_refs: Vec<&SparseExample> = primary_examples.iter().collect();
        let base_laplace = Self::train_laplace_refs_with_lambda_scratch(
            n_features,
            &primary_refs,
            sel.selected_lambda,
            sel.temperature,
            sel.calibration_bias,
            sel.calibration,
            max_passes,
            sel.scratch.as_mut(),
        );
        (base_laplace, false)
    }

    /// Trains a Laplace-augmented logistic model at fixed `l2_lambda` and `temperature`.
    #[inline(never)]
    pub fn train_laplace_with_lambda(
        n_features: usize,
        examples: &[SparseExample],
        l2_lambda: f64,
        temperature: f64,
        calibration: CalibrationMetrics,
        max_passes: usize,
    ) -> Self {
        let refs: Vec<&SparseExample> = examples.iter().collect();
        Self::train_laplace_refs_with_lambda_scratch(
            n_features,
            &refs,
            l2_lambda,
            temperature,
            0.0,
            calibration,
            max_passes,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn train_laplace_refs_with_lambda_scratch(
        n_features: usize,
        refs: &[&SparseExample],
        l2_lambda: f64,
        temperature: f64,
        calibration_bias: f64,
        calibration: CalibrationMetrics,
        max_passes: usize,
        scratch: Option<&mut IrlsScratch>,
    ) -> Self {
        let lambda = if l2_lambda.is_finite() && l2_lambda > 0.0 {
            l2_lambda
        } else {
            1.0
        };
        let temperature = safe_temperature_value(temperature);
        let calibration_bias = safe_bias_value(calibration_bias);
        let dim = n_features + 1;

        let (model, chol_l, is_diagonal) = if refs.is_empty() {
            let model = LogisticModel {
                n_features,
                intercept: 0.0,
                weights: vec![0.0_f64; n_features],
                l2_lambda: lambda,
                trained_n: 0,
            };
            let h00_sqrt = 1e-6_f64.sqrt();
            let lam_sqrt = lambda.sqrt();
            if n_features <= 128 {
                let mut chol = vec![0.0_f64; dim * dim];
                if let Some(slot) = chol.first_mut() {
                    *slot = h00_sqrt;
                }
                for j in 1..dim {
                    if let Some(slot) = chol.get_mut(j * dim + j) {
                        *slot = lam_sqrt;
                    }
                }
                (model, chol, false)
            } else {
                let mut diag = vec![lam_sqrt; dim];
                if let Some(slot) = diag.first_mut() {
                    *slot = h00_sqrt;
                }
                (model, diag, true)
            }
        } else if n_features <= 128 {
            let (model, chol) = LogisticModel::train_irls_cholesky_laplace_with_scratch(
                n_features,
                refs,
                lambda,
                max_passes.clamp(1, 30),
                scratch,
            );
            if dim.checked_mul(dim) == Some(chol.len()) {
                (model, chol, false)
            } else {
                let diag = diagonal_hessian_sqrt(n_features, refs, &model, lambda);
                (model, diag, true)
            }
        } else {
            let model = LogisticModel::train_coordinate_descent(
                n_features,
                refs,
                lambda,
                max_passes.clamp(1, 300),
            );
            let diag = diagonal_hessian_sqrt(n_features, refs, &model, lambda);
            (model, diag, true)
        };

        Self {
            calibrated: CalibratedLogisticModel {
                model,
                selected_lambda: lambda,
                temperature,
                calibration_bias,
                calibration,
            },
            chol_l,
            dim,
            is_diagonal,
        }
    }

    pub fn safe_temperature(&self) -> f64 {
        self.calibrated.safe_temperature()
    }

    pub fn safe_bias(&self) -> f64 {
        self.calibrated.safe_bias()
    }

    pub fn model(&self) -> &LogisticModel {
        &self.calibrated.model
    }

    pub fn calibration(&self) -> &CalibrationMetrics {
        &self.calibrated.calibration
    }

    /// Returns unscaled MAP logit `mu` and Laplace predictive logit variance `x^T H^{-1} x`.
    #[inline(never)]
    pub fn predictive_logit_mean_var(&self, features: &[usize]) -> (f64, f64) {
        let raw_mu = self.calibrated.model.linear_score(features);
        let mu = if raw_mu.is_finite() { raw_mu } else { 0.0 };
        let dim = self.dim;
        if dim == 0 {
            return (mu, 0.0);
        }
        let max_feat = self.calibrated.model.n_features.min(dim.saturating_sub(1));

        if self.is_diagonal || dim.checked_mul(dim) != Some(self.chol_l.len()) {
            if self.chol_l.len() != dim {
                return (mu, 0.0);
            }
            let mut var = 0.0_f64;
            if dim <= 129 {
                let mut seen = [false; 129];
                if let Some(flag) = seen.first_mut() {
                    *flag = true;
                }
                if let Some(&d0) = self.chol_l.first() {
                    if d0.is_finite() && d0 > 1e-12 {
                        let inv = 1.0 / d0;
                        var += inv * inv;
                    }
                }
                for &f in features {
                    if f < max_feat {
                        let idx = f + 1;
                        if let Some(flag) = seen.get_mut(idx) {
                            if !*flag {
                                *flag = true;
                                if let Some(&d) = self.chol_l.get(idx) {
                                    if d.is_finite() && d > 1e-12 {
                                        let inv = 1.0 / d;
                                        var += inv * inv;
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                let active = dedup_active_indices(features, max_feat);
                for &idx in &active {
                    if let Some(&d) = self.chol_l.get(idx) {
                        if d.is_finite() && d > 1e-12 {
                            let inv = 1.0 / d;
                            var += inv * inv;
                        }
                    }
                }
            }
            let safe_var = if var.is_finite() && var >= 0.0 {
                var
            } else {
                0.0
            };
            return (mu, safe_var);
        }

        // Forward-solve L v = x in place; var = ||v||_2^2 = x^T (L L^T)^{-1} x.
        if dim <= 129 {
            let mut v = [0.0_f64; 129];
            if let Some(v_slice) = v.get_mut(..dim) {
                if let Some(slot) = v_slice.first_mut() {
                    *slot = 1.0;
                }
                for &f in features {
                    if f < max_feat {
                        if let Some(slot) = v_slice.get_mut(f + 1) {
                            *slot = 1.0;
                        }
                    }
                }
                return (mu, forward_solve_chol_var(dim, &self.chol_l, v_slice));
            }
            return (mu, 0.0);
        }

        let mut v = vec![0.0_f64; dim];
        if let Some(slot) = v.first_mut() {
            *slot = 1.0;
        }
        for &f in features {
            if f < max_feat {
                if let Some(slot) = v.get_mut(f + 1) {
                    *slot = 1.0;
                }
            }
        }
        (mu, forward_solve_chol_var(dim, &self.chol_l, &mut v))
    }

    /// Computes Platt-calibrated MAP probability, MacKay probit-Laplace moderated mean,
    /// and 95% credible interval on the probability scale.
    #[inline(never)]
    pub fn predict_with_interval(&self, features: &[usize]) -> PredictiveInterval {
        const Z95: f64 = 1.959_963_984_540_054;
        let (mu, var) = self.predictive_logit_mean_var(features);
        let t = self.safe_temperature();
        let logit_mean = mu / t + self.safe_bias();
        let raw_logit_var = (var / (t * t)).max(0.0);
        let logit_var = if raw_logit_var.is_finite() {
            raw_logit_var
        } else {
            0.0
        };
        let logit_std = logit_var.sqrt();
        let mean = sigmoid(logit_mean);
        let denom = (1.0 + std::f64::consts::FRAC_PI_8 * logit_var).sqrt();
        let marginal_mean = sigmoid(logit_mean / denom);
        let ci_low = sigmoid(logit_mean - Z95 * logit_std);
        let ci_high = sigmoid(logit_mean + Z95 * logit_std);
        PredictiveInterval {
            mean,
            marginal_mean,
            logit_mean,
            logit_std,
            ci_low,
            ci_high,
        }
    }

    /// Draws a posterior parameter vector `theta = theta_MAP + L^{-T} z`, `z ~ N(0, I)`.
    #[inline(never)]
    pub fn sample_posterior_weights<R: rand::Rng>(&self, rng: &mut R) -> Vec<f64> {
        let dim = self.dim;
        if dim == 0 {
            return Vec::new();
        }
        let mut theta = Vec::with_capacity(dim);
        theta.push(self.calibrated.model.intercept);
        theta.extend(self.calibrated.model.weights.iter().copied().take(dim - 1));
        theta.resize(dim, 0.0);

        let mut z = Vec::with_capacity(dim);
        for _ in 0..dim {
            z.push(crate::sample_standard_normal(rng));
        }

        if self.is_diagonal || dim.checked_mul(dim) != Some(self.chol_l.len()) {
            if self.chol_l.len() == dim {
                for (t_slot, (&zi, &di)) in theta.iter_mut().zip(z.iter().zip(self.chol_l.iter())) {
                    if di.is_finite() && di > 1e-12 {
                        let step = zi / di;
                        if step.is_finite() {
                            *t_slot += step;
                        }
                    }
                }
            }
            return theta;
        }

        // Back-substitute L^T delta = z in place on `z`.
        for i in (0..dim).rev() {
            let mut sum = z.get(i).copied().unwrap_or(0.0);
            for k in (i + 1)..dim {
                sum -= self.chol_l.get(k * dim + i).copied().unwrap_or(0.0)
                    * z.get(k).copied().unwrap_or(0.0);
            }
            let lii = self.chol_l.get(i * dim + i).copied().unwrap_or(0.0);
            if !lii.is_finite() || lii <= 1e-12 {
                return theta;
            }
            let di = sum / lii;
            if !di.is_finite() {
                return theta;
            }
            if let Some(slot) = z.get_mut(i) {
                *slot = di;
            }
        }

        for (t_slot, &di) in theta.iter_mut().zip(z.iter()) {
            *t_slot += di;
        }
        theta
    }

    /// Evaluates a sampled `[intercept, w_0, ...]` parameter vector on deduplicated active
    /// features using this model's Platt `temperature` and `calibration_bias`.
    pub fn score_sample(&self, weights: &[f64], features: &[usize]) -> f64 {
        score_with_weights_and_bias(weights, features, self.safe_temperature(), self.safe_bias())
    }

    /// Evaluates a sampled `[intercept, w_0, ...]` parameter vector on deduplicated active features.
    pub fn score_with_weights(weights: &[f64], features: &[usize], temperature: f64) -> f64 {
        score_with_weights_and_bias(weights, features, temperature, 0.0)
    }
}

/// Exact Wilcoxon-Mann-Whitney ROC-AUC with average-rank tie handling.
pub fn compute_roc_auc(preds: &[(f64, bool)]) -> f64 {
    let n_pos = preds.iter().filter(|&&(_, y)| y).count();
    let n_neg = preds.len().saturating_sub(n_pos);
    if n_pos == 0 || n_neg == 0 {
        return 0.5;
    }

    let mut sorted: Vec<(f64, bool)> = preds
        .iter()
        .map(|&(p, y)| (if p.is_finite() { p } else { 0.5 }, y))
        .collect();
    crate::stable_sort(&mut sorted, &|a, b| a.0.total_cmp(&b.0));

    let mut rank_sum_pos = 0.0_f64;
    let mut idx = 0_usize;
    while idx < sorted.len() {
        let mut end = idx + 1;
        while end < sorted.len()
            && sorted
                .get(end)
                .zip(sorted.get(idx))
                .map(|(a, b)| (a.0 - b.0).abs() <= 1e-12)
                .unwrap_or(false)
        {
            end += 1;
        }
        // 1-based average rank for ties [idx..end]
        let avg_rank = ((idx + 1) + end) as f64 / 2.0;
        for row in sorted.iter().take(end).skip(idx) {
            if row.1 {
                rank_sum_pos += avg_rank;
            }
        }
        idx = end;
    }

    let u = rank_sum_pos - (n_pos as f64) * ((n_pos + 1) as f64) / 2.0;
    (u / ((n_pos as f64) * (n_neg as f64))).clamp(0.0, 1.0)
}

/// Compute ROC-AUC, Brier score, Log-Loss, 10-bin ECE, and Brier Skill Score from predictions.
pub fn evaluate_predictions(preds: &[(f64, bool)], method: &str) -> CalibrationMetrics {
    let n = preds.len();
    if n == 0 {
        return CalibrationMetrics::cold_start(0, 0, 0.0);
    }
    let positives = preds.iter().filter(|&&(_, y)| y).count();
    let base_rate = positives as f64 / n as f64;
    let baseline_brier = base_rate * (1.0 - base_rate);

    let mut brier_sum = 0.0_f64;
    let mut ll_sum = 0.0_f64;
    let mut bin_count = [0_usize; 10];
    let mut bin_pred = [0.0_f64; 10];
    let mut bin_pos = [0.0_f64; 10];

    for &(raw_p, y) in preds {
        let p = if raw_p.is_finite() {
            raw_p.clamp(1e-6, 1.0 - 1e-6)
        } else {
            base_rate.clamp(1e-6, 1.0 - 1e-6)
        };
        let yf = if y { 1.0 } else { 0.0 };
        let diff = p - yf;
        brier_sum += diff * diff;
        ll_sum += -(yf * p.ln() + (1.0 - yf) * (1.0 - p).ln());
        let b = ((p * 10.0).floor() as usize).min(9);
        if let (Some(c), Some(sp), Some(sy)) = (
            bin_count.get_mut(b),
            bin_pred.get_mut(b),
            bin_pos.get_mut(b),
        ) {
            *c += 1;
            *sp += p;
            *sy += yf;
        }
    }

    let mut ece = 0.0_f64;
    for b in 0..10 {
        let c = bin_count.get(b).copied().unwrap_or(0);
        if c > 0 {
            let avg_p = bin_pred.get(b).copied().unwrap_or(0.0) / c as f64;
            let avg_y = bin_pos.get(b).copied().unwrap_or(0.0) / c as f64;
            ece += (c as f64 / n as f64) * (avg_p - avg_y).abs();
        }
    }

    let brier_score = brier_sum / n as f64;
    let log_loss = ll_sum / n as f64;
    let roc_auc = compute_roc_auc(preds);
    let brier_skill_score = if baseline_brier > 1e-9 {
        1.0 - (brier_score / baseline_brier)
    } else {
        0.0
    };

    CalibrationMetrics {
        sample_n: n,
        positives,
        base_rate,
        roc_auc,
        brier_score,
        log_loss,
        ece,
        brier_skill_score,
        method: method.to_string(),
    }
}

/// Deterministic class-stratified fold assignment partitioning positive and negative
/// indices separately across `0..k` so imbalanced or clustered cohorts maintain balanced
/// class proportions and fold sizes.
fn stratified_fold_assignments(examples: &[SparseExample], k: usize) -> Vec<usize> {
    let n = examples.len();
    let mut fold_of = vec![0_usize; n];
    if k <= 1 {
        return fold_of;
    }

    let mut pos_indices = Vec::new();
    let mut neg_indices = Vec::new();
    for (i, ex) in examples.iter().enumerate() {
        if ex.label {
            pos_indices.push(i);
        } else {
            neg_indices.push(i);
        }
    }

    let pos_len = pos_indices.len();
    for (rank, idx) in pos_indices.into_iter().enumerate() {
        if let Some(slot) = fold_of.get_mut(idx) {
            *slot = rank % k;
        }
    }
    for (rank, idx) in neg_indices.into_iter().enumerate() {
        if let Some(slot) = fold_of.get_mut(idx) {
            *slot = (rank + pos_len) % k;
        }
    }
    fold_of
}

fn collect_oof_logits(
    n_features: usize,
    examples: &[SparseExample],
    l2_lambda: f64,
    folds: usize,
    max_passes: usize,
) -> (usize, Vec<(f64, bool)>) {
    let n = examples.len();
    if n == 0 {
        return (0, Vec::new());
    }
    let k = folds.clamp(2, 5).min(n);
    let fold_of = stratified_fold_assignments(examples, k);
    let mut oof_logits: Vec<(f64, bool)> = Vec::with_capacity(n);
    let mut train_set: Vec<&SparseExample> = Vec::with_capacity(n);
    let mut test_set: Vec<&SparseExample> = Vec::with_capacity(n / k + 1);

    for fold in 0..k {
        train_set.clear();
        test_set.clear();
        for (ex, &assigned_fold) in examples.iter().zip(fold_of.iter()) {
            if assigned_fold == fold {
                test_set.push(ex);
            } else {
                train_set.push(ex);
            }
        }
        let model = LogisticModel::train_refs(n_features, &train_set, l2_lambda, max_passes);
        for &ex in &test_set {
            oof_logits.push((model.linear_score(&ex.features), ex.label));
        }
    }

    (k, oof_logits)
}

/// Zero-allocation mean binary cross-entropy computed directly from raw logits.
fn mean_log_loss_from_logits(logits: &[f64], labels: &[bool]) -> f64 {
    let n = logits.len().min(labels.len());
    if n == 0 {
        return f64::INFINITY;
    }
    let mut sum = 0.0_f64;
    for (&z, &y_bool) in logits.iter().zip(labels.iter()) {
        let zc = if z.is_finite() { z } else { 0.0 };
        let log1p_exp = if zc > 0.0 {
            zc + (-zc).exp().ln_1p()
        } else {
            zc.exp().ln_1p()
        };
        let y = if y_bool { 1.0 } else { 0.0 };
        sum += log1p_exp - y * zc;
    }
    sum / n as f64
}

/// 2D damped Newton Platt calibration `p = sigmoid(a * z + b)` with `a = 1 / T in [0.4, 2.0]`
/// and `b in [-1.5, 1.5]`. Minimizes mean out-of-fold negative log-likelihood (strictly convex)
/// via projected closed-form 2x2 Newton steps (ridge `1e-6`) with Armijo-style backtracking.
/// At an interior optimum the KKT condition on `b` gives `mean(p_hat) == mean(y)`.
/// Returns `(temperature, calibration_bias)`.
fn fit_platt_newton(oof_logits: &[(f64, bool)]) -> (f64, f64) {
    const A_MIN: f64 = 1.0 / TEMP_MAX;
    const A_MAX: f64 = 1.0 / TEMP_MIN;
    const EDGE: f64 = 1e-12;
    const RIDGE: f64 = 1e-6;

    let nll = |a: f64, b: f64| -> (f64, usize) {
        let mut sum = 0.0_f64;
        let mut count = 0_usize;
        for &(z, y_bool) in oof_logits {
            if !z.is_finite() {
                continue;
            }
            let t = a * z + b;
            let log1p_exp = if t > 0.0 {
                t + (-t).exp().ln_1p()
            } else {
                t.exp().ln_1p()
            };
            let y = if y_bool { 1.0 } else { 0.0 };
            sum += log1p_exp - y * t;
            count += 1;
        }
        if count == 0 {
            (f64::INFINITY, 0)
        } else {
            (sum / count as f64, count)
        }
    };

    let (mut cur_loss, valid_n) = nll(1.0, 0.0);
    if valid_n == 0 || !cur_loss.is_finite() {
        return (1.0, 0.0);
    }
    let inv_n = 1.0 / valid_n as f64;

    let mut a = 1.0_f64;
    let mut b = 0.0_f64;
    for _ in 0..50 {
        let (mut g_a, mut g_b) = (0.0_f64, 0.0_f64);
        let (mut h_aa, mut h_ab, mut h_bb) = (0.0_f64, 0.0_f64, 0.0_f64);
        for &(z, y_bool) in oof_logits {
            if !z.is_finite() {
                continue;
            }
            let p = sigmoid(a * z + b);
            let y = if y_bool { 1.0 } else { 0.0 };
            let r = p - y;
            let v = p * (1.0 - p);
            g_a += r * z;
            g_b += r;
            h_aa += v * z * z;
            h_ab += v * z;
            h_bb += v;
        }
        g_a *= inv_n;
        g_b *= inv_n;
        h_aa = h_aa * inv_n + RIDGE;
        h_ab *= inv_n;
        h_bb = h_bb * inv_n + RIDGE;

        if !(g_a.is_finite() && g_b.is_finite() && h_aa.is_finite() && h_ab.is_finite())
            || !h_bb.is_finite()
        {
            break;
        }

        // Projected active set: freeze a coordinate sitting on a bound whose descent leaves the box.
        let a_fixed = (a <= A_MIN + EDGE && g_a > 0.0) || (a >= A_MAX - EDGE && g_a < 0.0);
        let b_fixed = (b <= BIAS_MIN + EDGE && g_b > 0.0) || (b >= BIAS_MAX - EDGE && g_b < 0.0);
        let (mut d_a, mut d_b) = match (a_fixed, b_fixed) {
            (true, true) => break,
            (true, false) => (0.0, g_b / h_bb),
            (false, true) => (g_a / h_aa, 0.0),
            (false, false) => {
                let det = h_aa * h_bb - h_ab * h_ab;
                if det.is_finite() && det > 1e-14 {
                    (
                        (h_bb * g_a - h_ab * g_b) / det,
                        (h_aa * g_b - h_ab * g_a) / det,
                    )
                } else {
                    (g_a / h_aa, g_b / h_bb)
                }
            }
        };
        if !d_a.is_finite() || !d_b.is_finite() {
            break;
        }
        let max_d = d_a.abs().max(d_b.abs());
        if max_d > 2.0 {
            let scale = 2.0 / max_d;
            d_a *= scale;
            d_b *= scale;
        }
        let free_grad_sq =
            (if a_fixed { 0.0 } else { g_a * g_a }) + (if b_fixed { 0.0 } else { g_b * g_b });
        if free_grad_sq.sqrt() < 1e-10 {
            break;
        }

        let mut step = 1.0_f64;
        let mut accepted = false;
        for _ in 0..16 {
            let cand_a = (a - step * d_a).clamp(A_MIN, A_MAX);
            let cand_b = (b - step * d_b).clamp(BIAS_MIN, BIAS_MAX);
            if (cand_a - a).abs() <= EDGE && (cand_b - b).abs() <= EDGE {
                step *= 0.5;
                continue;
            }
            let (next_loss, _) = nll(cand_a, cand_b);
            let predicted = g_a * (a - cand_a) + g_b * (b - cand_b);
            if next_loss.is_finite() && next_loss <= cur_loss - 1e-4 * predicted.max(0.0) {
                let improved = cur_loss - next_loss;
                a = cand_a;
                b = cand_b;
                cur_loss = next_loss;
                accepted = true;
                if improved < 1e-16 {
                    accepted = false;
                }
                break;
            }
            step *= 0.5;
        }
        if !accepted {
            break;
        }
    }

    let t = 1.0 / a;
    let temperature = if t.is_finite() {
        t.clamp(TEMP_MIN, TEMP_MAX)
    } else {
        1.0
    };
    let bias = if b.is_finite() {
        b.clamp(BIAS_MIN, BIAS_MAX)
    } else {
        0.0
    };
    (temperature, bias)
}

fn logits_to_preds(logits: &[(f64, bool)], temperature: f64, bias: f64) -> Vec<(f64, bool)> {
    logits
        .iter()
        .map(|&(z, y)| (sigmoid(z / temperature + bias), y))
        .collect()
}

/// Deterministic class-stratified K-fold out-of-sample cross-validation of `LogisticModel`.
pub fn cross_validate_logistic(
    n_features: usize,
    examples: &[SparseExample],
    l2_lambda: f64,
    folds: usize,
) -> CalibrationMetrics {
    let n = examples.len();
    let positives = examples.iter().filter(|e| e.label).count();
    let base_rate = if n > 0 {
        positives as f64 / n as f64
    } else {
        0.0
    };
    if n < 20 || positives < 3 || (n - positives) < 3 {
        return CalibrationMetrics::cold_start(n, positives, base_rate);
    }

    let (k, oof_logits) = collect_oof_logits(n_features, examples, l2_lambda, folds, 80);
    let oof = logits_to_preds(&oof_logits, 1.0, 0.0);
    let method = format!("l2_logistic_cv{k}");
    evaluate_predictions(&oof, &method)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stratified_folds_balance_imbalanced_clustered_cohorts() {
        // Pathological layout where all 10 positives sit at `i % 5 == 0`.
        let examples: Vec<SparseExample> = (0..50)
            .map(|i| {
                let is_pos = i % 5 == 0;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1.0,
                }
            })
            .collect();

        let folds = stratified_fold_assignments(&examples, 5);
        assert_eq!(folds.len(), 50);

        let mut pos_counts = [0_usize; 5];
        let mut neg_counts = [0_usize; 5];
        for (ex, &f) in examples.iter().zip(folds.iter()) {
            assert!(f < 5);
            if ex.label {
                if let Some(c) = pos_counts.get_mut(f) {
                    *c += 1;
                }
            } else if let Some(c) = neg_counts.get_mut(f) {
                *c += 1;
            }
        }
        assert_eq!(pos_counts, [2, 2, 2, 2, 2]);
        assert_eq!(neg_counts, [8, 8, 8, 8, 8]);

        // Uneven positive/negative counts keep per-fold class & total counts within 1.
        let uneven: Vec<SparseExample> = (0..33)
            .map(|i| {
                let is_pos = i < 7;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1.0,
                }
            })
            .collect();
        let uneven_folds = stratified_fold_assignments(&uneven, 5);
        let mut u_pos = [0_usize; 5];
        let mut u_neg = [0_usize; 5];
        for (ex, &f) in uneven.iter().zip(uneven_folds.iter()) {
            assert!(f < 5);
            if ex.label {
                if let Some(c) = u_pos.get_mut(f) {
                    *c += 1;
                }
            } else if let Some(c) = u_neg.get_mut(f) {
                *c += 1;
            }
        }
        for (&p, &n) in u_pos.iter().zip(u_neg.iter()) {
            assert!((1..=2).contains(&p));
            assert!((5..=6).contains(&n));
            assert!((6..=7).contains(&(p + n)));
        }
    }

    #[test]
    fn cross_validate_logistic_emits_dynamic_k_method_and_separates_clustered_positives() {
        let examples: Vec<SparseExample> = (0..60)
            .map(|i| {
                let is_pos = i % 5 == 0;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1.0,
                }
            })
            .collect();

        let cv3 = cross_validate_logistic(2, &examples, 1.0, 3);
        assert_eq!(cv3.method, "l2_logistic_cv3");
        assert_eq!(cv3.sample_n, 60);
        assert_eq!(cv3.positives, 12);
        assert!(cv3.roc_auc > 0.90, "expected high AUC, got {}", cv3.roc_auc);

        let cv5 = cross_validate_logistic(2, &examples, 1.0, 5);
        assert_eq!(cv5.method, "l2_logistic_cv5");
        assert_eq!(cv5.sample_n, 60);
        assert_eq!(cv5.positives, 12);
        assert!(cv5.roc_auc > 0.90, "expected high AUC, got {}", cv5.roc_auc);

        let cv_clamped_low = cross_validate_logistic(2, &examples, 1.0, 1);
        assert_eq!(cv_clamped_low.method, "l2_logistic_cv2");

        let cv_clamped_high = cross_validate_logistic(2, &examples, 1.0, 9);
        assert_eq!(cv_clamped_high.method, "l2_logistic_cv5");
    }

    #[test]
    fn sigmoid_logit_and_cold_start_handle_non_finite_inputs() {
        assert_eq!(sigmoid(f64::NAN).to_bits(), 0.5_f64.to_bits());
        assert_eq!(sigmoid(-f64::NAN).to_bits(), 0.5_f64.to_bits());
        assert_eq!(sigmoid(f64::INFINITY).to_bits(), 1.0_f64.to_bits());
        assert_eq!(sigmoid(f64::NEG_INFINITY).to_bits(), 0.0_f64.to_bits());
        assert!((sigmoid(0.0) - 0.5).abs() < 1e-12);

        assert_eq!(logit(f64::NAN).to_bits(), 0.0_f64.to_bits());
        assert_eq!(logit(f64::INFINITY).to_bits(), 0.0_f64.to_bits());
        assert_eq!(logit(f64::NEG_INFINITY).to_bits(), 0.0_f64.to_bits());
        assert!(logit(0.5).abs() < 1e-12);

        let cs_nan = CalibrationMetrics::cold_start(10, 3, f64::NAN);
        assert_eq!(cs_nan.base_rate.to_bits(), 0.0_f64.to_bits());
        assert!(cs_nan.brier_score.is_finite());
        assert!(cs_nan.log_loss.is_finite());

        let cs_inf = CalibrationMetrics::cold_start(10, 3, f64::INFINITY);
        assert_eq!(cs_inf.base_rate.to_bits(), 0.0_f64.to_bits());
        assert!(cs_inf.brier_score.is_finite());
        assert!(cs_inf.log_loss.is_finite());
    }

    #[test]
    fn irls_duplicate_features_exact_hessian_convergence() {
        // 40 duplicate-[0, 0] examples (32 pos, 8 neg) + 10 empty examples (2 pos, 8 neg).
        // With the old `ia != ib` Hessian bug (3v instead of 4v), the 2x2 Schur complement
        // goes negative at lambda = 1.0 and Cholesky aborts on iteration 0 with w = 0.
        let mut dup_examples = Vec::with_capacity(50);
        let mut single_examples = Vec::with_capacity(50);
        for i in 0..40 {
            let label = i < 32;
            dup_examples.push(SparseExample {
                features: vec![0, 0],
                label,
                weight: 1.0,
            });
            single_examples.push(SparseExample {
                features: vec![0],
                label,
                weight: 1.0,
            });
        }
        for i in 0..10 {
            let label = i < 2;
            dup_examples.push(SparseExample {
                features: Vec::new(),
                label,
                weight: 1.0,
            });
            single_examples.push(SparseExample {
                features: Vec::new(),
                label,
                weight: 1.0,
            });
        }

        let lambda = 1.0;
        let model_dup = LogisticModel::train(1, &dup_examples, lambda, 20);
        // Substituting u = 2*w maps 0.5 * lambda * w^2 to 0.5 * (lambda / 4) * u^2.
        let model_single = LogisticModel::train(1, &single_examples, lambda / 4.0, 20);

        let w_dup = model_dup.weights.first().copied().unwrap_or(f64::NAN);
        let w_single = model_single.weights.first().copied().unwrap_or(f64::NAN);
        assert!(model_dup.intercept.is_finite());
        assert!(
            w_dup.is_finite() && w_dup > 0.5,
            "expected positive learned weight, got {w_dup}"
        );
        assert!(
            (model_dup.intercept - model_single.intercept).abs() < 1e-7,
            "intercept mismatch: dup={} vs single={}",
            model_dup.intercept,
            model_single.intercept
        );
        assert!(
            (2.0 * w_dup - w_single).abs() < 1e-7,
            "scaled weight mismatch: 2*w_dup={} vs w_single={}",
            2.0 * w_dup,
            w_single
        );

        // Verify exact KKT stationarity for the duplicate-feature model.
        let mut g0 = 0.0_f64;
        let mut g1 = lambda * w_dup;
        for ex in &dup_examples {
            let p = model_dup.predict_proba(&ex.features);
            let y = if ex.label { 1.0 } else { 0.0 };
            let r = ex.weight * (p - y);
            g0 += r;
            g1 += r * (ex.features.len() as f64);
        }
        assert!(g0.abs() < 1e-7, "expected KKT |g0| < 1e-7, got {g0}");
        assert!(g1.abs() < 1e-7, "expected KKT |g1| < 1e-7, got {g1}");

        // Verify mixed multi-feature duplicates + lower-triangle off-diagonals.
        let mut multi = Vec::with_capacity(50);
        let patterns: [(&[usize], usize); 5] = [
            (&[0, 1, 0], 7),
            (&[1, 0], 6),
            (&[0, 1], 6),
            (&[1, 1], 4),
            (&[], 2),
        ];
        for (feats, pos_n) in patterns {
            for i in 0..10 {
                multi.push(SparseExample {
                    features: feats.to_vec(),
                    label: i < pos_n,
                    weight: 1.0,
                });
            }
        }
        let multi_model = LogisticModel::train(2, &multi, lambda, 20);
        assert!(multi_model.intercept.is_finite());
        let mw0 = multi_model.weights.first().copied().unwrap_or(f64::NAN);
        let mw1 = multi_model.weights.get(1).copied().unwrap_or(f64::NAN);
        assert!(mw0.is_finite() && mw1.is_finite());
        let mut mg0 = 0.0_f64;
        let mut mg1 = lambda * mw0;
        let mut mg2 = lambda * mw1;
        for ex in &multi {
            let p = multi_model.predict_proba(&ex.features);
            let y = if ex.label { 1.0 } else { 0.0 };
            let r = ex.weight * (p - y);
            mg0 += r;
            for &f in &ex.features {
                if f == 0 {
                    mg1 += r;
                } else if f == 1 {
                    mg2 += r;
                }
            }
        }
        assert!(mg0.abs() < 1e-7, "expected KKT |mg0| < 1e-7, got {mg0}");
        assert!(mg1.abs() < 1e-7, "expected KKT |mg1| < 1e-7, got {mg1}");
        assert!(mg2.abs() < 1e-7, "expected KKT |mg2| < 1e-7, got {mg2}");
    }

    #[test]
    fn huge_weights_do_not_produce_nan_false_convergence() {
        let irls_examples: Vec<SparseExample> = (0..8)
            .map(|i| {
                let is_pos = i < 4;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1e308,
                }
            })
            .collect();
        let irls_model = LogisticModel::train(2, &irls_examples, 1.0, 20);
        assert!(irls_model.intercept.is_finite());
        assert!(irls_model.weights.iter().all(|w| w.is_finite()));
        let p_irls = irls_model.predict_proba(&[0]);
        assert!(p_irls.is_finite() && (0.0..=1.0).contains(&p_irls));

        let cd_examples: Vec<SparseExample> = (0..8)
            .map(|i| {
                let is_pos = i < 4;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![129] },
                    label: is_pos,
                    weight: 1e308,
                }
            })
            .collect();
        let cd_model = LogisticModel::train(130, &cd_examples, 1.0, 20);
        assert!(cd_model.intercept.is_finite());
        assert!(cd_model.weights.iter().all(|w| w.is_finite()));
        let p_cd = cd_model.predict_proba(&[0]);
        assert!(p_cd.is_finite() && (0.0..=1.0).contains(&p_cd));
    }

    #[test]
    fn auto_calibrated_selects_lambda_and_calibrates_separable_data() {
        let examples: Vec<SparseExample> = (0..120)
            .map(|i| {
                let bucket = i % 4;
                let k = i / 4;
                let (features, label) = match bucket {
                    0 => (vec![0, 2], k != 15),
                    1 => (vec![0, 3], k % 4 != 0),
                    2 => (vec![1, 2], k % 4 == 0),
                    _ => (vec![1, 3], k == 15),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();

        let cal = LogisticModel::train_auto_calibrated(4, &examples, 30);
        assert!(AUTO_CALIBRATED_LAMBDA_GRID.contains(&cal.selected_lambda));
        assert!((cal.model.l2_lambda - cal.selected_lambda).abs() < 1e-12);
        assert!(cal.temperature.is_finite());
        assert!((TEMP_MIN..=TEMP_MAX).contains(&cal.temperature));
        assert_eq!(cal.calibration.method, "l2_logistic_cv5_temp");
        assert_eq!(cal.calibration.sample_n, 120);
        assert_eq!(cal.calibration.positives, 60);
        assert!(cal.calibration.roc_auc.is_finite() && cal.calibration.roc_auc > 0.82);
        assert!(cal.calibration.brier_score.is_finite() && cal.calibration.brier_score < 0.15);
        assert!(cal.calibration.log_loss.is_finite() && cal.calibration.log_loss < 0.45);
        assert!(cal.calibration.ece.is_finite() && cal.calibration.ece < 0.10);
        assert!(cal.calibration.brier_skill_score.is_finite());
        assert!(cal.calibration.brier_skill_score > 0.40);

        let p_pos = cal.predict_proba(&[0, 2]);
        let p_neg = cal.predict_proba(&[1, 3]);
        assert!(p_pos.is_finite() && p_pos > 0.70 && p_pos < 1.0);
        assert!(p_neg.is_finite() && p_neg > 0.0 && p_neg < 0.30);

        let contribs = cal.contributions(&[0, 2]);
        assert_eq!(contribs.len(), 2);
        assert!(contribs.iter().all(|&(_, w)| w.is_finite()));
        let contrib_sum: f64 = contribs.iter().map(|&(_, w)| w).sum();
        let expected_logit =
            cal.model.intercept / cal.temperature + cal.calibration_bias + contrib_sum;
        assert!((cal.calibrated_logit(&[0, 2]) - expected_logit).abs() < 1e-12);
        assert!((BIAS_MIN..=BIAS_MAX).contains(&cal.calibration_bias));

        let eval_ll = |logits: &[(f64, bool)], temp: f64, bias: f64| -> f64 {
            let preds = logits_to_preds(logits, temp, bias);
            evaluate_predictions(&preds, "test").log_loss
        };

        // Interior analytical optimum: z = +-2.0 with 80%/20% labels => T* = 2 / ln(4).
        let mut interior_logits = Vec::with_capacity(100);
        for i in 0..50 {
            interior_logits.push((2.0, i < 40));
            interior_logits.push((-2.0, i < 10));
        }
        let (t_int, b_int) = fit_platt_newton(&interior_logits);
        let expected_t = 2.0 / 4.0_f64.ln();
        assert!((t_int - expected_t).abs() < 1e-5);
        assert!(b_int.abs() < 1e-6);
        assert!(eval_ll(&interior_logits, t_int, b_int) < eval_ll(&interior_logits, 1.0, 0.0));
        let zs: Vec<f64> = interior_logits.iter().map(|&(z, _)| z).collect();
        let ys: Vec<bool> = interior_logits.iter().map(|&(_, y)| y).collect();
        let fast_ll = mean_log_loss_from_logits(&zs, &ys);
        assert!((fast_ll - eval_ll(&interior_logits, 1.0, 0.0)).abs() < 1e-12);
        assert!(mean_log_loss_from_logits(&[], &[]).is_infinite());
        assert!(mean_log_loss_from_logits(&[f64::NAN], &[true]).is_finite());

        // Overconfident logits clamp cleanly at TEMP_MAX = 2.5 and improve log-loss.
        let mut over_logits = Vec::with_capacity(100);
        for i in 0..50 {
            over_logits.push((6.0, i < 40));
            over_logits.push((-6.0, i < 10));
        }
        let (t_over, b_over) = fit_platt_newton(&over_logits);
        assert!((t_over - TEMP_MAX).abs() < 1e-6);
        assert!(b_over.abs() < 1e-6);
        assert!(eval_ll(&over_logits, t_over, b_over) < eval_ll(&over_logits, 1.0, 0.0));

        // Underconfident logits clamp cleanly at TEMP_MIN = 0.5 and improve log-loss.
        let mut under_logits = Vec::with_capacity(100);
        for i in 0..50 {
            under_logits.push((0.4, i < 45));
            under_logits.push((-0.4, i < 5));
        }
        let (t_under, b_under) = fit_platt_newton(&under_logits);
        assert!((t_under - TEMP_MIN).abs() < 1e-6);
        assert!(b_under.abs() < 1e-6);
        assert!(eval_ll(&under_logits, t_under, b_under) < eval_ll(&under_logits, 1.0, 0.0));

        // Cold-start fallback stays finite with neutral temperature 1.0 and bias 0.0.
        let small: Vec<SparseExample> = examples.iter().take(8).cloned().collect();
        let cal_small = LogisticModel::train_auto_calibrated(4, &small, 20);
        assert!((cal_small.temperature - 1.0).abs() < 1e-12);
        assert!(cal_small.calibration_bias.abs() < 1e-12);
        assert_eq!(cal_small.calibration.method, "prior_fallback");
        let p_small = cal_small.predict_proba(&[0]);
        assert!(p_small.is_finite() && (0.0..=1.0).contains(&p_small));
    }

    #[test]
    fn platt_calibration_matches_base_rate_on_imbalanced_cohort() {
        // 20% base rate: group A (z = 0.5) 36/60 positive, group B (z = -1.5) 4/140 positive.
        let mut logits: Vec<(f64, bool)> = Vec::with_capacity(200);
        for i in 0..60 {
            logits.push((0.5, i < 36));
        }
        for i in 0..140 {
            logits.push((-1.5, i < 4));
        }
        let base_rate = logits.iter().filter(|&&(_, y)| y).count() as f64 / logits.len() as f64;
        assert!((base_rate - 0.20).abs() < 1e-12);

        let (t, b) = fit_platt_newton(&logits);
        assert!((TEMP_MIN..=TEMP_MAX).contains(&t));
        assert!((BIAS_MIN..=BIAS_MAX).contains(&b));
        assert!(
            b.abs() < BIAS_MAX - 1e-3,
            "bias must stay interior, got {b}"
        );

        let preds = logits_to_preds(&logits, t, b);
        let mean_p = preds.iter().map(|&(p, _)| p).sum::<f64>() / preds.len() as f64;
        assert!(
            (mean_p - base_rate).abs() < 1e-3,
            "KKT mean calibration violated: mean_p={mean_p}, base_rate={base_rate}"
        );

        // Platt fit never worsens log-loss relative to the raw logits.
        let raw = evaluate_predictions(&logits_to_preds(&logits, 1.0, 0.0), "raw");
        let cal = evaluate_predictions(&preds, "platt");
        assert!(cal.log_loss <= raw.log_loss + 1e-12);
        assert!(cal.ece.is_finite() && cal.ece < 0.05);

        // Laplace predict_with_interval MAP mean stays consistent with calibrated.predict_proba.
        let imbalanced_examples: Vec<SparseExample> = (0..150)
            .map(|i| {
                let bucket = i % 3;
                let k = i / 3;
                let (features, label) = match bucket {
                    0 => (vec![0, 3], k % 5 < 2),
                    1 => (vec![1, 3], k % 6 == 0 && k < 48),
                    _ => (vec![2, 4], k == 10 || k == 35),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();
        let lap = LaplaceLogisticModel::train_laplace_auto_calibrated(5, &imbalanced_examples, 30);
        assert!((lap.calibration().base_rate - 0.20).abs() < 1e-12);
        for q in [&[0_usize, 3][..], &[1, 3], &[2, 4]] {
            let pi = lap.predict_with_interval(q);
            assert!((pi.mean - lap.calibrated.predict_proba(q)).abs() < 1e-12);
        }
    }

    #[test]
    fn laplace_cholesky_matches_exact_hessian_inverse_quadratic_form() {
        use rand::SeedableRng;

        let lambda = 1.5;
        let examples: Vec<SparseExample> = (0..60)
            .map(|i| {
                let k = i / 6;
                let (features, label) = match i % 6 {
                    0 => (vec![0, 2], k < 8),
                    1 => (vec![0, 3], k < 6),
                    2 => (vec![1, 2], k < 4),
                    3 => (vec![1, 3], k < 2),
                    4 => (vec![0, 0], k < 7),
                    _ => (Vec::new(), k < 5),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();
        let positives = examples.iter().filter(|e| e.label).count();
        let lap = LaplaceLogisticModel::train_laplace_with_lambda(
            4,
            &examples,
            lambda,
            1.0,
            CalibrationMetrics::cold_start(examples.len(), positives, positives as f64 / 60.0),
            30,
        );

        let dim = 5_usize;
        assert!(!lap.is_diagonal);
        assert_eq!(lap.dim, dim);
        assert_eq!(lap.chol_l.len(), dim * dim);
        for row in 0..dim {
            for col in (row + 1)..dim {
                let upper = lap.chol_l.get(row * dim + col).copied().unwrap_or(f64::NAN);
                assert_eq!(upper.to_bits(), 0.0_f64.to_bits());
            }
        }

        let mut theta = vec![lap.model().intercept];
        theta.extend(lap.model().weights.iter().copied());
        let refs: Vec<&SparseExample> = examples.iter().collect();
        let mut grad = vec![0.0_f64; dim];
        let mut hess = vec![0.0_f64; dim * dim];
        assemble_irls_system(
            4,
            &refs,
            &theta,
            lambda,
            &mut grad,
            &mut hess,
            &mut Vec::new(),
        );

        for row in 0..dim {
            for col in 0..=row {
                let mut prod = 0.0_f64;
                for k in 0..=col {
                    let lrk = lap.chol_l.get(row * dim + k).copied().unwrap_or(0.0);
                    let lck = lap.chol_l.get(col * dim + k).copied().unwrap_or(0.0);
                    prod += lrk * lck;
                }
                let hrc = hess.get(row * dim + col).copied().unwrap_or(f64::NAN);
                assert!(
                    (prod - hrc).abs() < 1e-10,
                    "L*L^T mismatch at ({row}, {col}): {prod} vs {hrc}"
                );
            }
        }

        let mut scratch_l = vec![0.0_f64; dim * dim];
        let mut scratch_y = vec![0.0_f64; dim];
        let mut sol = vec![0.0_f64; dim];
        let queries: [&[usize]; 6] = [&[], &[0], &[0, 2], &[1, 3], &[0, 1, 2, 3], &[0, 0]];
        for q in queries {
            let mut x = vec![0.0_f64; dim];
            for idx in dedup_active_indices(q, 4) {
                if let Some(slot) = x.get_mut(idx) {
                    *slot = 1.0;
                }
            }
            assert!(cholesky_solve_in_place(
                dim,
                &hess,
                &x,
                &mut scratch_l,
                &mut scratch_y,
                &mut sol,
            ));
            let expected_var: f64 = x.iter().zip(sol.iter()).map(|(&a, &b)| a * b).sum();
            let (mu, got_var) = lap.predictive_logit_mean_var(q);
            assert!((mu - lap.model().linear_score(q)).abs() < 1e-12);
            assert!(
                (got_var - expected_var).abs() < 1e-10,
                "variance mismatch for {q:?}: {got_var} vs {expected_var}"
            );
        }

        // Empty-data prior Hessian checks for full and diagonal paths.
        let empty_full = LaplaceLogisticModel::train_laplace_with_lambda(
            4,
            &[],
            2.0,
            1.0,
            CalibrationMetrics::cold_start(0, 0, 0.0),
            20,
        );
        assert!(!empty_full.is_diagonal);
        assert_eq!(empty_full.chol_l.len(), 25);
        let (_, v_empty) = empty_full.predictive_logit_mean_var(&[]);
        assert!(((v_empty - 1e6) / 1e6).abs() < 1e-9);
        let (_, v_empty_f0) = empty_full.predictive_logit_mean_var(&[0]);
        assert!(((v_empty_f0 - (1e6 + 0.5)) / 1e6).abs() < 1e-9);

        let empty_diag = LaplaceLogisticModel::train_laplace_with_lambda(
            130,
            &[],
            2.0,
            1.0,
            CalibrationMetrics::cold_start(0, 0, 0.0),
            20,
        );
        assert!(empty_diag.is_diagonal);
        assert_eq!(empty_diag.chol_l.len(), 131);
        let (_, v_diag_f0) = empty_diag.predictive_logit_mean_var(&[0]);
        assert!(((v_diag_f0 - (1e6 + 0.5)) / 1e6).abs() < 1e-9);

        // Deserialized legacy / empty chol_l and dim == 0 safeguards.
        let mut legacy = lap.clone();
        legacy.chol_l.clear();
        let (leg_mu, leg_var) = legacy.predictive_logit_mean_var(&[0, 2]);
        assert!((leg_mu - lap.model().linear_score(&[0, 2])).abs() < 1e-12);
        assert_eq!(leg_var.to_bits(), 0.0_f64.to_bits());
        let mut rng = rand::rngs::StdRng::seed_from_u64(7);
        let leg_sample = legacy.sample_posterior_weights(&mut rng);
        assert_eq!(leg_sample.len(), dim);
        for (&got, &expected) in leg_sample.iter().zip(theta.iter()) {
            assert!((got - expected).abs() < 1e-12);
        }

        let mut zero_dim = lap.clone();
        zero_dim.dim = 0;
        assert!(zero_dim.sample_posterior_weights(&mut rng).is_empty());
        assert_eq!(
            zero_dim.predictive_logit_mean_var(&[0]).1.to_bits(),
            0.0_f64.to_bits()
        );

        // score_with_weights handles empty weights, duplicates, out-of-range features, and matches MAP.
        assert_eq!(
            LaplaceLogisticModel::score_with_weights(&[], &[0], 1.0).to_bits(),
            0.5_f64.to_bits()
        );
        let s_map =
            LaplaceLogisticModel::score_with_weights(&theta, &[0, 2], lap.safe_temperature());
        assert!((s_map - lap.calibrated.predict_proba(&[0, 2])).abs() < 1e-12);
        let s_single = LaplaceLogisticModel::score_with_weights(&theta, &[0], 1.0);
        let s_dup = LaplaceLogisticModel::score_with_weights(&theta, &[0, 0, 99], 1.0);
        assert!((s_single - s_dup).abs() < 1e-12);
        let s_nan = LaplaceLogisticModel::score_with_weights(&[f64::NAN, 1.0], &[0], f64::NAN);
        assert!((s_nan - sigmoid(1.0)).abs() < 1e-12);
    }

    #[test]
    fn laplace_mackay_moderates_small_sample_probabilities_toward_half() {
        let small: Vec<SparseExample> = (0..6)
            .map(|i| {
                let is_pos = i < 3;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1.0,
                }
            })
            .collect();

        let lap = LaplaceLogisticModel::train_laplace_with_lambda(
            2,
            &small,
            0.5,
            1.0,
            CalibrationMetrics::cold_start(6, 3, 0.5),
            30,
        );
        let pi_pos = lap.predict_with_interval(&[0]);
        let pi_neg = lap.predict_with_interval(&[1]);

        assert!(pi_pos.logit_std.is_finite() && pi_pos.logit_std > 0.3);
        assert!(pi_pos.mean > 0.5 && pi_pos.marginal_mean > 0.5);
        assert!(
            pi_pos.marginal_mean < pi_pos.mean,
            "expected positive MacKay moderation: marginal={} vs mean={}",
            pi_pos.marginal_mean,
            pi_pos.mean
        );
        assert!(pi_pos.ci_low <= pi_pos.marginal_mean && pi_pos.marginal_mean <= pi_pos.ci_high);
        assert!(pi_pos.ci_low <= pi_pos.mean && pi_pos.mean <= pi_pos.ci_high);

        assert!(pi_neg.mean < 0.5 && pi_neg.marginal_mean < 0.5);
        assert!(
            pi_neg.marginal_mean > pi_neg.mean,
            "expected negative MacKay moderation: marginal={} vs mean={}",
            pi_neg.marginal_mean,
            pi_neg.mean
        );
        assert!(pi_neg.ci_low <= pi_neg.marginal_mean && pi_neg.marginal_mean <= pi_neg.ci_high);
        assert!(pi_neg.ci_low <= pi_neg.mean && pi_neg.mean <= pi_neg.ci_high);

        // Temperature scaling scales both logit_mean and logit_std linearly by 1 / T.
        let lap_t2 = LaplaceLogisticModel::train_laplace_with_lambda(
            2,
            &small,
            0.5,
            2.0,
            CalibrationMetrics::cold_start(6, 3, 0.5),
            30,
        );
        assert!((lap_t2.safe_temperature() - 2.0).abs() < 1e-12);
        assert!((lap_t2.model().l2_lambda - 0.5).abs() < 1e-12);
        assert_eq!(lap_t2.calibration().sample_n, 6);
        let pi_t2 = lap_t2.predict_with_interval(&[0]);
        assert!((pi_t2.logit_mean - 0.5 * pi_pos.logit_mean).abs() < 1e-12);
        assert!((pi_t2.logit_std - 0.5 * pi_pos.logit_std).abs() < 1e-12);

        // Cold-start auto-calibration uses neutral temperature and captures Laplace factor.
        let auto_small = LaplaceLogisticModel::train_laplace_auto_calibrated(2, &small, 30);
        assert!((auto_small.safe_temperature() - 1.0).abs() < 1e-12);
        assert_eq!(auto_small.calibration().method, "prior_fallback");
        assert!((auto_small.model().l2_lambda - DEFAULT_AUTO_LAMBDA).abs() < 1e-12);
        let auto_pi = auto_small.predict_with_interval(&[0]);
        assert!(auto_pi.marginal_mean < auto_pi.mean);
    }

    #[test]
    fn laplace_diagonal_fallback_and_interval_bounds() {
        use rand::SeedableRng;

        let lambda = 1.5;
        let examples: Vec<SparseExample> = (0..40)
            .map(|i| {
                let k = i / 4;
                let (features, label) = match i % 4 {
                    0 => (vec![0, 129], k < 8),
                    1 => (vec![0, 0], k < 7),
                    2 => (vec![64], k < 3),
                    _ => (vec![129], k < 2),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();
        let positives = examples.iter().filter(|e| e.label).count();
        let diag_model = LaplaceLogisticModel::train_laplace_with_lambda(
            130,
            &examples,
            lambda,
            1.0,
            CalibrationMetrics::cold_start(examples.len(), positives, positives as f64 / 40.0),
            40,
        );

        assert!(diag_model.is_diagonal);
        assert_eq!(diag_model.dim, 131);
        assert_eq!(diag_model.chol_l.len(), 131);
        assert!(diag_model.chol_l.iter().all(|&d| d.is_finite() && d > 0.0));
        let d0 = diag_model.chol_l.first().copied().unwrap_or(0.0);
        assert!(d0 >= 1e-6_f64.sqrt() - 1e-12);

        // Verify exact diagonal Hessian entries with duplicate multiplicity x_ni^2.
        let mut expected_h0 = 0.0_f64;
        let mut expected_h1 = lambda;
        for ex in &examples {
            let p = sigmoid(diag_model.model().linear_score(&ex.features));
            let v = ex.weight * p * (1.0 - p);
            expected_h0 += v;
            let count0 = ex.features.iter().filter(|&&f| f == 0).count() as f64;
            expected_h1 += v * count0 * count0;
        }
        assert!((d0 - expected_h0.max(1e-6).sqrt()).abs() < 1e-10);
        let d1 = diag_model.chol_l.get(1).copied().unwrap_or(0.0);
        assert!((d1 - expected_h1.sqrt()).abs() < 1e-10);

        let queries: [&[usize]; 5] = [&[], &[0], &[0, 129], &[50], &[64]];
        for q in queries {
            let pi = diag_model.predict_with_interval(q);
            assert!(pi.mean.is_finite() && pi.marginal_mean.is_finite());
            assert!(pi.logit_mean.is_finite() && pi.logit_std.is_finite() && pi.logit_std > 0.0);
            assert!(pi.ci_low <= pi.marginal_mean && pi.marginal_mean <= pi.ci_high);
            assert!(pi.ci_low <= pi.mean && pi.mean <= pi.ci_high);
        }
        let seen_std = diag_model.predict_with_interval(&[0]).logit_std;
        let unseen_std = diag_model.predict_with_interval(&[50]).logit_std;
        assert!(
            unseen_std > seen_std,
            "unseen feature std {unseen_std} should exceed seen feature std {seen_std}"
        );

        let mut rng = rand::rngs::StdRng::seed_from_u64(101);
        let draw = diag_model.sample_posterior_weights(&mut rng);
        assert_eq!(draw.len(), 131);
        assert!(draw.iter().all(|w| w.is_finite()));

        // Huge-weight stress test keeps Laplace factors, intervals, and draws strictly finite.
        let huge_irls: Vec<SparseExample> = (0..8)
            .map(|i| {
                let is_pos = i < 4;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![1] },
                    label: is_pos,
                    weight: 1e308,
                }
            })
            .collect();
        let huge_full = LaplaceLogisticModel::train_laplace_with_lambda(
            2,
            &huge_irls,
            1.0,
            1.0,
            CalibrationMetrics::cold_start(8, 4, 0.5),
            20,
        );
        assert!(huge_full.chol_l.iter().all(|d| d.is_finite()));
        let huge_pi = huge_full.predict_with_interval(&[0]);
        assert!(huge_pi.ci_low.is_finite() && huge_pi.ci_high.is_finite());
        assert!(huge_full
            .sample_posterior_weights(&mut rng)
            .iter()
            .all(|w| w.is_finite()));

        let huge_cd: Vec<SparseExample> = (0..8)
            .map(|i| {
                let is_pos = i < 4;
                SparseExample {
                    features: if is_pos { vec![0] } else { vec![129] },
                    label: is_pos,
                    weight: 1e308,
                }
            })
            .collect();
        let huge_diag = LaplaceLogisticModel::train_laplace_with_lambda(
            130,
            &huge_cd,
            1.0,
            1.0,
            CalibrationMetrics::cold_start(8, 4, 0.5),
            20,
        );
        assert!(huge_diag.chol_l.iter().all(|d| d.is_finite()));
        let huge_diag_pi = huge_diag.predict_with_interval(&[0]);
        assert!(huge_diag_pi.ci_low.is_finite() && huge_diag_pi.ci_high.is_finite());
        assert!(huge_diag
            .sample_posterior_weights(&mut rng)
            .iter()
            .all(|w| w.is_finite()));
    }

    #[test]
    fn laplace_posterior_samples_track_map_and_covariance() {
        use rand::SeedableRng;

        let lambda = 2.0;
        let dim = 4_usize;
        let mut examples = Vec::with_capacity(80);
        let patterns: [(&[usize], usize); 4] = [(&[0, 1], 16), (&[0, 2], 12), (&[1], 8), (&[2], 4)];
        for (feats, pos_n) in patterns {
            for i in 0..20 {
                examples.push(SparseExample {
                    features: feats.to_vec(),
                    label: i < pos_n,
                    weight: 1.0,
                });
            }
        }
        let lap = LaplaceLogisticModel::train_laplace_with_lambda(
            3,
            &examples,
            lambda,
            1.0,
            CalibrationMetrics::cold_start(80, 40, 0.5),
            30,
        );
        assert!(!lap.is_diagonal);
        assert_eq!(lap.dim, dim);
        assert_eq!(lap.chol_l.len(), dim * dim);

        let mut theta_map = vec![lap.model().intercept];
        theta_map.extend(lap.model().weights.iter().copied());
        let refs: Vec<&SparseExample> = examples.iter().collect();
        let mut grad = vec![0.0_f64; dim];
        let mut hess = vec![0.0_f64; dim * dim];
        assemble_irls_system(
            3,
            &refs,
            &theta_map,
            lambda,
            &mut grad,
            &mut hess,
            &mut Vec::new(),
        );

        let mut cov_true = vec![0.0_f64; dim * dim];
        let mut scratch_l = vec![0.0_f64; dim * dim];
        let mut scratch_y = vec![0.0_f64; dim];
        let mut basis = vec![0.0_f64; dim];
        let mut col_sol = vec![0.0_f64; dim];
        for j in 0..dim {
            basis.fill(0.0);
            if let Some(slot) = basis.get_mut(j) {
                *slot = 1.0;
            }
            assert!(cholesky_solve_in_place(
                dim,
                &hess,
                &basis,
                &mut scratch_l,
                &mut scratch_y,
                &mut col_sol,
            ));
            for i in 0..dim {
                if let (Some(dst), Some(&val)) = (cov_true.get_mut(i * dim + j), col_sol.get(i)) {
                    *dst = val;
                }
            }
        }

        let draws = 6_000_usize;
        let draws_f = draws as f64;
        let mut rng = rand::rngs::StdRng::seed_from_u64(42);
        let mut samples = Vec::with_capacity(draws);
        let mut mean_hat = vec![0.0_f64; dim];
        for _ in 0..draws {
            let s = lap.sample_posterior_weights(&mut rng);
            assert_eq!(s.len(), dim);
            for (m, &val) in mean_hat.iter_mut().zip(s.iter()) {
                *m += val;
            }
            samples.push(s);
        }
        for m in &mut mean_hat {
            *m /= draws_f;
        }

        let mut cov_hat = vec![0.0_f64; dim * dim];
        for s in &samples {
            for i in 0..dim {
                let di = s.get(i).copied().unwrap_or(0.0) - mean_hat.get(i).copied().unwrap_or(0.0);
                for j in 0..dim {
                    let dj =
                        s.get(j).copied().unwrap_or(0.0) - mean_hat.get(j).copied().unwrap_or(0.0);
                    if let Some(slot) = cov_hat.get_mut(i * dim + j) {
                        *slot += di * dj;
                    }
                }
            }
        }
        for c in &mut cov_hat {
            *c /= (draws - 1) as f64;
        }

        let mut checked_off_diag = false;
        for i in 0..dim {
            let t_i = theta_map.get(i).copied().unwrap_or(0.0);
            let m_i = mean_hat.get(i).copied().unwrap_or(0.0);
            let v_i = cov_true.get(i * dim + i).copied().unwrap_or(0.0);
            let se_mean = (v_i / draws_f).sqrt();
            assert!(
                (m_i - t_i).abs() < 6.0 * se_mean,
                "mean mismatch at {i}: sample={m_i} vs map={t_i} (se={se_mean})"
            );
            for j in 0..dim {
                let v_j = cov_true.get(j * dim + j).copied().unwrap_or(0.0);
                let c_true = cov_true.get(i * dim + j).copied().unwrap_or(0.0);
                let c_hat = cov_hat.get(i * dim + j).copied().unwrap_or(0.0);
                let se_cov = ((v_i * v_j + c_true * c_true) / draws_f).sqrt();
                assert!(
                    (c_hat - c_true).abs() < 6.0 * se_cov,
                    "cov mismatch at ({i}, {j}): sample={c_hat} vs true={c_true} (se={se_cov})"
                );
                if i != j && c_true.abs() > 0.02 {
                    assert!(
                        c_hat * c_true > 0.0,
                        "off-diagonal sign mismatch at ({i}, {j}): sample={c_hat} vs true={c_true}"
                    );
                    checked_off_diag = true;
                }
            }
        }
        assert!(checked_off_diag);
    }

    #[test]
    fn laplace_95_ci_coverage_on_synthetic_logistic_data() {
        use rand::{Rng, SeedableRng};

        let theta_true = [-0.2_f64, 0.9, -0.8, 0.5, -0.4];
        let mut rng = rand::rngs::StdRng::seed_from_u64(202_612);
        let trials = 20_usize;
        let n_train = 200_usize;
        let mut covered = 0_usize;
        let mut total = 0_usize;

        for _ in 0..trials {
            let mut examples = Vec::with_capacity(n_train);
            for _ in 0..n_train {
                let mut features = Vec::new();
                let mut z = theta_true[0];
                for f in 0..4_usize {
                    if rng.gen_bool(0.45) {
                        features.push(f);
                        if let Some(&w) = theta_true.get(f + 1) {
                            z += w;
                        }
                    }
                }
                let label = rng.gen_bool(sigmoid(z));
                examples.push(SparseExample {
                    features,
                    label,
                    weight: 1.0,
                });
            }

            let lap = LaplaceLogisticModel::train_laplace_auto_calibrated(4, &examples, 30);
            assert!(!lap.is_diagonal);
            assert_eq!(lap.calibration().method, "l2_logistic_cv5_temp");

            for mask in 0_u8..16 {
                let mut features = Vec::new();
                let mut z_true = theta_true[0];
                for f in 0..4_usize {
                    if (mask & (1_u8 << f)) != 0 {
                        features.push(f);
                        if let Some(&w) = theta_true.get(f + 1) {
                            z_true += w;
                        }
                    }
                }
                let p_true = sigmoid(z_true);
                let pi = lap.predict_with_interval(&features);
                assert!(pi.ci_low.is_finite() && pi.ci_high.is_finite() && pi.ci_low <= pi.ci_high);
                assert!(pi.ci_low <= pi.mean && pi.mean <= pi.ci_high);
                assert!(pi.ci_low <= pi.marginal_mean && pi.marginal_mean <= pi.ci_high);
                if p_true >= pi.ci_low && p_true <= pi.ci_high {
                    covered += 1;
                }
                total += 1;
            }
        }

        let coverage = covered as f64 / total as f64;
        assert!(
            coverage >= 0.80,
            "expected 95% CI coverage >= 0.80, got {coverage:.3} ({covered}/{total})"
        );
    }

    #[test]
    fn roc_auc_matches_pairwise_wins_with_ties() {
        use rand::{rngs::StdRng, Rng, SeedableRng};
        let mut rng = StdRng::seed_from_u64(7);
        for (n, levels) in [(2, 2), (9, 3), (60, 5), (60, 1000)] {
            for _ in 0..50 {
                let preds: Vec<_> = (0..n)
                    .map(|_| {
                        (
                            rng.gen_range(0..levels) as f64 / levels as f64,
                            rng.gen_bool(0.33),
                        )
                    })
                    .collect();
                let (mut wins, mut pairs) = (0.0, 0.0);
                for (buyer, _) in preds.iter().filter(|p| p.1) {
                    for (other, _) in preds.iter().filter(|p| !p.1) {
                        pairs += 1.0;
                        wins += if buyer > other {
                            1.0
                        } else if buyer == other {
                            0.5
                        } else {
                            0.0
                        };
                    }
                }
                let expected = if pairs > 0.0 { wins / pairs } else { 0.5 };
                assert!((compute_roc_auc(&preds) - expected).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn laplace_score_sample_applies_platt_bias_and_matches_predict_with_interval() {
        use rand::SeedableRng;

        let examples: Vec<SparseExample> = (0..120)
            .map(|i| {
                let bucket = i % 3;
                let k = i / 3;
                let (features, label) = match bucket {
                    0 => (vec![0, 3], k < 16),
                    1 => (vec![1, 3], k < 6),
                    _ => (vec![2, 4], k < 2),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();

        let mut lap = LaplaceLogisticModel::train_laplace_auto_calibrated(5, &examples, 30);
        lap.calibrated.temperature = 1.4;
        lap.calibrated.calibration_bias = -0.35;

        let mut theta_map = vec![lap.model().intercept];
        theta_map.extend(lap.model().weights.iter().copied());

        for q in [&[0_usize, 3][..], &[1, 3], &[2, 4], &[0, 0, 99]] {
            let s_sample = lap.score_sample(&theta_map, q);
            let pi = lap.predict_with_interval(q);
            assert!(s_sample.is_finite() && (0.0..=1.0).contains(&s_sample));
            if q.len() <= 2 {
                assert!(
                    (s_sample - pi.mean).abs() < 1e-12,
                    "score_sample={s_sample} vs pi.mean={} on {q:?}",
                    pi.mean
                );
                let s_nobias =
                    LaplaceLogisticModel::score_with_weights(&theta_map, q, lap.safe_temperature());
                assert!(
                    (s_sample - s_nobias).abs() > 1e-2,
                    "score_sample must apply non-zero calibration_bias"
                );
            }
        }
        assert!(
            (lap.score_sample(&theta_map, &[0]) - lap.score_sample(&theta_map, &[0, 0, 99])).abs()
                < 1e-12
        );
        assert_eq!(lap.score_sample(&[], &[0]).to_bits(), 0.5_f64.to_bits());

        let mut rng = rand::rngs::StdRng::seed_from_u64(202_701);
        let draws = 2_000_usize;
        let q = &[0_usize, 3];
        let mut sum = 0.0_f64;
        for _ in 0..draws {
            let w = lap.sample_posterior_weights(&mut rng);
            let p = lap.score_sample(&w, q);
            assert!(p.is_finite() && (0.0..=1.0).contains(&p));
            sum += p;
        }
        let mc_mean = sum / draws as f64;
        let pi = lap.predict_with_interval(q);
        assert!(
            (mc_mean - pi.marginal_mean).abs() < 0.025,
            "posterior MC mean {mc_mean:.4} drifted from MacKay marginal_mean {:.4}",
            pi.marginal_mean
        );
    }

    #[test]
    fn laplace_aux_transfer_gates_on_calibrated_oof_log_loss() {
        use rand::{Rng, SeedableRng};

        let true_w = [-0.6_f64, 1.3, -1.1, 0.9, -0.8, 0.7, -0.6];
        let mut rng = rand::rngs::StdRng::seed_from_u64(202_702);

        let make_examples = |rng: &mut rand::rngs::StdRng,
                             n: usize,
                             intercept_shift: f64,
                             flip_signal: bool|
         -> Vec<SparseExample> {
            let mut out = Vec::with_capacity(n);
            for _ in 0..n {
                let mut feats = Vec::new();
                let mut z = true_w[0] + intercept_shift;
                for f in 0..6_usize {
                    if rng.gen_bool(0.45) {
                        feats.push(f);
                        if let Some(&w) = true_w.get(f + 1) {
                            z += if flip_signal { -w } else { w };
                        }
                    }
                }
                let label = rng.gen_bool(sigmoid(z));
                out.push(SparseExample {
                    features: feats,
                    label,
                    weight: 1.0,
                });
            }
            out
        };

        let primary = make_examples(&mut rng, 48, 0.0, false);
        let base_only = LaplaceLogisticModel::train_laplace_auto_calibrated(6, &primary, 30);

        let helpful_aux = make_examples(&mut rng, 240, 1.2, false);
        let (transferred, used_helpful) =
            LaplaceLogisticModel::train_laplace_with_aux_transfer(6, &primary, &helpful_aux, 30);
        assert!(
            used_helpful,
            "expected helpful shifted-base-rate aux transfer to be accepted"
        );
        assert!(
            transferred.calibration().log_loss + 1e-4 < base_only.calibration().log_loss,
            "accepted aux transfer must strictly improve calibrated OOF log-loss: {} vs {}",
            transferred.calibration().log_loss,
            base_only.calibration().log_loss
        );

        let harmful_aux = make_examples(&mut rng, 240, 0.0, true);
        let (rejected, used_harmful) =
            LaplaceLogisticModel::train_laplace_with_aux_transfer(6, &primary, &harmful_aux, 30);
        assert!(
            !used_harmful,
            "expected anti-correlated aux transfer to be rejected"
        );
        assert!((rejected.calibration().log_loss - base_only.calibration().log_loss).abs() < 1e-12);
    }

    #[test]
    fn train_auto_calibrated_with_grid_supports_custom_single_and_invalid_grids() {
        let examples: Vec<SparseExample> = (0..120)
            .map(|i| {
                let bucket = i % 4;
                let k = i / 4;
                let (features, label) = match bucket {
                    0 => (vec![0, 2], k != 15),
                    1 => (vec![0, 3], k % 4 != 0),
                    2 => (vec![1, 2], k % 4 == 0),
                    _ => (vec![1, 3], k == 15),
                };
                SparseExample {
                    features,
                    label,
                    weight: 1.0,
                }
            })
            .collect();

        // Unsorted custom grid with duplicate & non-positive entries filters/sorts/dedups cleanly.
        let custom_grid = [20.0, 2.0, -5.0, 0.25, 2.0, f64::NAN];
        let custom = LogisticModel::train_auto_calibrated_with_grid(4, &examples, &custom_grid, 30);
        assert!([0.25_f64, 2.0, 20.0].contains(&custom.selected_lambda));
        assert!((custom.model.l2_lambda - custom.selected_lambda).abs() < 1e-12);
        assert_eq!(custom.calibration.method, "l2_logistic_cv5_temp");
        assert!(custom.calibration.roc_auc > 0.82);
        assert!((TEMP_MIN..=TEMP_MAX).contains(&custom.safe_temperature()));
        assert!((BIAS_MIN..=BIAS_MAX).contains(&custom.safe_bias()));

        // Single-point custom grid skips inner CV and runs 5-fold OOF directly at that lambda.
        let single = LogisticModel::train_auto_calibrated_with_grid(4, &examples, &[3.25], 30);
        assert!((single.selected_lambda - 3.25).abs() < 1e-12);
        assert!((single.model.l2_lambda - 3.25).abs() < 1e-12);
        assert_eq!(single.calibration.method, "l2_logistic_cv5_temp");
        assert!(single.calibration.roc_auc > 0.82);

        // Empty or all-invalid grids fall back identically to train_auto_calibrated.
        let default_cal = LogisticModel::train_auto_calibrated(4, &examples, 30);
        let invalid_cal = LogisticModel::train_auto_calibrated_with_grid(
            4,
            &examples,
            &[f64::NAN, -1.0, 0.0, f64::INFINITY],
            30,
        );
        assert!((invalid_cal.selected_lambda - default_cal.selected_lambda).abs() < 1e-12);
        assert!((invalid_cal.safe_temperature() - default_cal.safe_temperature()).abs() < 1e-12);
        assert!((invalid_cal.safe_bias() - default_cal.safe_bias()).abs() < 1e-12);
        assert!(
            (invalid_cal.calibration.log_loss - default_cal.calibration.log_loss).abs() < 1e-12
        );

        // Cold-start with custom grid selects from the provided custom grid.
        let small: Vec<SparseExample> = examples.iter().take(8).cloned().collect();
        let cold_custom =
            LogisticModel::train_auto_calibrated_with_grid(4, &small, &[3.0, 7.0], 20);
        assert!([3.0_f64, 7.0].contains(&cold_custom.selected_lambda));
        assert_eq!(cold_custom.calibration.method, "prior_fallback");

        // Public safe_temperature clamps extreme and non-finite temperatures safely.
        let mut clamped = single;
        clamped.temperature = 99.0;
        assert!((clamped.safe_temperature() - TEMP_MAX).abs() < 1e-12);
        clamped.temperature = 0.01;
        assert!((clamped.safe_temperature() - TEMP_MIN).abs() < 1e-12);
        clamped.temperature = f64::NAN;
        assert!((clamped.safe_temperature() - 1.0).abs() < 1e-12);
    }
}
