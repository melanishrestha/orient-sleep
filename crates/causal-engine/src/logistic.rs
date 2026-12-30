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

/// L2 logistic model with CV-selected regularization and 1D Newton temperature scaling.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalibratedLogisticModel {
    pub model: LogisticModel,
    pub selected_lambda: f64,
    pub temperature: f64,
    pub calibration: CalibrationMetrics,
}

impl CalibratedLogisticModel {
    fn safe_temperature(&self) -> f64 {
        if self.temperature.is_finite() && self.temperature > 0.0 {
            self.temperature.clamp(TEMP_MIN, TEMP_MAX)
        } else {
            1.0
        }
    }

    /// Temperature-scaled logit `linear_score(features) / T`.
    pub fn calibrated_logit(&self, features: &[usize]) -> f64 {
        self.model.linear_score(features) / self.safe_temperature()
    }

    /// Temperature-calibrated probability `sigmoid(linear_score(features) / T)`.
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
    let Some(mat_len) = dim.checked_mul(dim) else {
        return false;
    };
    if dim == 0
        || a.len() != mat_len
        || b.len() != dim
        || l.len() != mat_len
        || y.len() != dim
        || x.len() != dim
    {
        return false;
    }
    for i in 0..dim {
        for j in 0..=i {
            let mut sum = a.get(i * dim + j).copied().unwrap_or(0.0);
            for k in 0..j {
                let lik = l.get(i * dim + k).copied().unwrap_or(0.0);
                let ljk = l.get(j * dim + k).copied().unwrap_or(0.0);
                sum -= lik * ljk;
            }
            if i == j {
                if !sum.is_finite() || sum <= 1e-12 {
                    return false;
                }
                if let Some(slot) = l.get_mut(i * dim + j) {
                    *slot = sum.sqrt();
                }
            } else {
                let ljj = l.get(j * dim + j).copied().unwrap_or(0.0);
                if !ljj.is_finite() || ljj <= 1e-12 {
                    return false;
                }
                let val = sum / ljj;
                if !val.is_finite() {
                    return false;
                }
                if let Some(slot) = l.get_mut(i * dim + j) {
                    *slot = val;
                }
            }
        }
    }

    // Forward substitution: L y = b
    for i in 0..dim {
        let mut sum = b.get(i).copied().unwrap_or(0.0);
        for k in 0..i {
            sum -= l.get(i * dim + k).copied().unwrap_or(0.0) * y.get(k).copied().unwrap_or(0.0);
        }
        let lii = l.get(i * dim + i).copied().unwrap_or(0.0);
        if !lii.is_finite() || lii <= 1e-12 {
            return false;
        }
        let val = sum / lii;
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
            sum -= l.get(k * dim + i).copied().unwrap_or(0.0) * x.get(k).copied().unwrap_or(0.0);
        }
        let lii = l.get(i * dim + i).copied().unwrap_or(0.0);
        if !lii.is_finite() || lii <= 1e-12 {
            return false;
        }
        let val = sum / lii;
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
        let dim = n_features + 1; // index 0 = unregularized intercept, 1..=n_features = L2 weights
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
        let mut theta = vec![0.0_f64; dim];
        if let Some(slot) = theta.first_mut() {
            *slot = logit(base_p);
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

        let mut grad = vec![0.0_f64; dim];
        let mut hess = vec![0.0_f64; dim * dim];
        let mut chol_l = vec![0.0_f64; dim * dim];
        let mut chol_y = vec![0.0_f64; dim];
        let mut delta = vec![0.0_f64; dim];
        let mut cand = vec![0.0_f64; dim];
        let mut cur_obj = objective(&theta);

        for _ in 0..max_iters {
            grad.fill(0.0);
            hess.fill(0.0);

            for &ex in examples {
                let w = if ex.weight.is_finite() && ex.weight > 0.0 {
                    ex.weight
                } else {
                    1.0
                };
                let mut z = theta.first().copied().unwrap_or(0.0);
                for &f in &ex.features {
                    if let Some(&wj) = theta.get(f + 1) {
                        z += wj;
                    }
                }
                let p = sigmoid(z);
                let y = if ex.label { 1.0 } else { 0.0 };
                let r = w * (p - y);
                let v = w * (p * (1.0 - p)).max(1e-6);

                if let Some(g0) = grad.first_mut() {
                    *g0 += r;
                }
                if let Some(h00) = hess.first_mut() {
                    *h00 += v;
                }
                for (a_pos, &fa) in ex.features.iter().enumerate() {
                    if fa >= n_features {
                        continue;
                    }
                    let ia = fa + 1;
                    if let Some(ga) = grad.get_mut(ia) {
                        *ga += r;
                    }
                    if let Some(ha0) = hess.get_mut(ia * dim) {
                        *ha0 += v;
                    }
                    // Write lower triangle only (`row >= col`), counting both ordered pairs
                    // for duplicate features (`b_offset != 0 && ia == ib`).
                    for (b_offset, &fb) in ex.features.iter().skip(a_pos).enumerate() {
                        if fb >= n_features {
                            continue;
                        }
                        let ib = fb + 1;
                        let (row, col) = if ia >= ib { (ia, ib) } else { (ib, ia) };
                        let contrib = if b_offset != 0 && ia == ib {
                            2.0 * v
                        } else {
                            v
                        };
                        if let Some(hrc) = hess.get_mut(row * dim + col) {
                            *hrc += contrib;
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
                if let Some(gj) = grad.get_mut(j) {
                    *gj += lambda * wj;
                }
                if let Some(hjj) = hess.get_mut(j * dim + j) {
                    *hjj += lambda;
                }
            }

            if grad.iter().any(|g| !g.is_finite()) {
                break;
            }
            let grad_inf = grad.iter().map(|g| g.abs()).fold(0.0_f64, f64::max);
            if grad_inf < 1e-8 {
                break;
            }

            if !cholesky_solve_in_place(dim, &hess, &grad, &mut chol_l, &mut chol_y, &mut delta) {
                break;
            }

            // Backtracking line search ensuring monotone objective decrease.
            let mut step = 1.0_f64;
            let mut accepted = false;
            for _ in 0..12 {
                for ((slot, &th), &dj) in cand.iter_mut().zip(theta.iter()).zip(delta.iter()) {
                    *slot = (th - step * dj).clamp(-10.0, 10.0);
                }
                let next_obj = objective(&cand);
                if next_obj.is_finite() && next_obj <= cur_obj + 1e-12 {
                    theta.copy_from_slice(&cand);
                    cur_obj = next_obj;
                    accepted = true;
                    break;
                }
                step *= 0.5;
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
            if step_inf < 1e-8 {
                break;
            }
        }

        let intercept = theta.first().copied().unwrap_or(0.0);
        let weights = theta.into_iter().skip(1).collect();
        Self {
            n_features,
            intercept,
            weights,
            l2_lambda: lambda,
            trained_n: examples.len(),
        }
    }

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

    /// Evaluates the 4-point L2 grid `[0.5, 1.5, 4.0, 10.0]` via 5-fold stratified CV,
    /// selects the `lambda` minimizing OOF log-loss, fits 1D damped Newton temperature
    /// scaling `T` clamped to `[0.5, 2.5]` on the winning OOF logits, and trains the final
    /// model on all examples.
    pub fn train_auto_calibrated(
        n_features: usize,
        examples: &[SparseExample],
        max_passes: usize,
    ) -> CalibratedLogisticModel {
        let n = examples.len();
        let positives = examples.iter().filter(|e| e.label).count();
        let base_rate = if n > 0 {
            positives as f64 / n as f64
        } else {
            0.0
        };
        if n < 20 || positives < 3 || (n - positives) < 3 {
            let model = Self::train(n_features, examples, DEFAULT_AUTO_LAMBDA, max_passes);
            return CalibratedLogisticModel {
                model,
                selected_lambda: DEFAULT_AUTO_LAMBDA,
                temperature: 1.0,
                calibration: CalibrationMetrics::cold_start(n, positives, base_rate),
            };
        }

        let k = 5_usize.min(n);
        let fold_of = stratified_fold_assignments(examples, k);
        let mut oof_labels: Vec<bool> = Vec::with_capacity(n);
        let mut train_set: Vec<&SparseExample> = Vec::with_capacity(n);
        let mut test_set: Vec<&SparseExample> = Vec::with_capacity(n / k + 1);
        for fold in 0..k {
            for (ex, &assigned_fold) in examples.iter().zip(fold_of.iter()) {
                if assigned_fold == fold {
                    oof_labels.push(ex.label);
                }
            }
        }

        let mut best_lambda = DEFAULT_AUTO_LAMBDA;
        let mut best_loss = f64::INFINITY;
        let mut cur_logits: Vec<f64> = Vec::with_capacity(n);
        let mut best_logits: Vec<f64> = Vec::with_capacity(n);

        for lambda in AUTO_CALIBRATED_LAMBDA_GRID {
            cur_logits.clear();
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
                let model = Self::train_refs(n_features, &train_set, lambda, max_passes);
                for &ex in &test_set {
                    cur_logits.push(model.linear_score(&ex.features));
                }
            }
            let log_loss = mean_log_loss_from_logits(&cur_logits, &oof_labels);
            if log_loss.is_finite() && log_loss < best_loss {
                best_loss = log_loss;
                best_lambda = lambda;
                std::mem::swap(&mut best_logits, &mut cur_logits);
            }
        }

        let best_oof_logits: Vec<_> = best_logits.into_iter().zip(oof_labels).collect();
        let temperature = fit_temperature_newton(&best_oof_logits);
        let calibrated_preds = logits_to_preds(&best_oof_logits, temperature);
        let method = format!("l2_logistic_cv{k}_temp");
        let calibration = evaluate_predictions(&calibrated_preds, &method);
        let model = Self::train(n_features, examples, best_lambda, max_passes);

        CalibratedLogisticModel {
            model,
            selected_lambda: best_lambda,
            temperature,
            calibration,
        }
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

/// 1D damped Newton solver for temperature scaling `p = sigmoid(z / T)` with `T in [0.5, 2.5]`.
/// Optimizes the strictly convex inverse temperature `alpha = 1 / T in [0.4, 2.0]` to minimize
/// out-of-fold negative log-likelihood with monotone backtracking line search.
fn fit_temperature_newton(oof_logits: &[(f64, bool)]) -> f64 {
    const ALPHA_MIN: f64 = 1.0 / TEMP_MAX;
    const ALPHA_MAX: f64 = 1.0 / TEMP_MIN;

    if oof_logits.is_empty() {
        return 1.0;
    }

    let nll = |alpha: f64| -> (f64, usize) {
        let mut sum = 0.0_f64;
        let mut count = 0_usize;
        for &(z, y_bool) in oof_logits {
            if !z.is_finite() {
                continue;
            }
            let az = alpha * z;
            let log1p_exp = if az > 0.0 {
                az + (-az).exp().ln_1p()
            } else {
                az.exp().ln_1p()
            };
            let y = if y_bool { 1.0 } else { 0.0 };
            sum += log1p_exp - y * az;
            count += 1;
        }
        if count == 0 {
            (f64::INFINITY, 0)
        } else {
            (sum / count as f64, count)
        }
    };

    let (mut cur_loss, valid_n) = nll(1.0);
    if valid_n == 0 || !cur_loss.is_finite() {
        return 1.0;
    }

    let mut alpha = 1.0_f64;
    for _ in 0..25 {
        let mut grad = 0.0_f64;
        let mut hess = 0.0_f64;
        for &(z, y_bool) in oof_logits {
            if !z.is_finite() {
                continue;
            }
            let p = sigmoid(alpha * z);
            let y = if y_bool { 1.0 } else { 0.0 };
            grad += (p - y) * z;
            hess += p * (1.0 - p) * z * z;
        }
        grad /= valid_n as f64;
        hess = hess / valid_n as f64 + 1e-9;

        if !grad.is_finite() || !hess.is_finite() || hess <= 1e-12 {
            break;
        }

        let at_low = (alpha - ALPHA_MIN).abs() <= 1e-12 && grad >= 0.0;
        let at_high = (alpha - ALPHA_MAX).abs() <= 1e-12 && grad <= 0.0;
        if grad.abs() < 1e-10 || at_low || at_high {
            break;
        }

        let delta = (grad / hess).clamp(-1.0, 1.0);
        if !delta.is_finite() || delta.abs() < 1e-12 {
            break;
        }

        let mut step = 1.0_f64;
        let mut accepted = false;
        for _ in 0..12 {
            let cand = (alpha - step * delta).clamp(ALPHA_MIN, ALPHA_MAX);
            if (cand - alpha).abs() <= 1e-12 {
                step *= 0.5;
                continue;
            }
            let (next_loss, _) = nll(cand);
            if next_loss.is_finite() && next_loss < cur_loss {
                alpha = cand;
                cur_loss = next_loss;
                accepted = true;
                break;
            }
            step *= 0.5;
        }
        if !accepted {
            break;
        }
    }

    let t = 1.0 / alpha;
    if t.is_finite() {
        t.clamp(TEMP_MIN, TEMP_MAX)
    } else {
        1.0
    }
}

fn logits_to_preds(logits: &[(f64, bool)], temperature: f64) -> Vec<(f64, bool)> {
    logits
        .iter()
        .map(|&(z, y)| (sigmoid(z / temperature), y))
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
    let oof = logits_to_preds(&oof_logits, 1.0);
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
        let expected_logit = cal.model.intercept / cal.temperature + contrib_sum;
        assert!((cal.calibrated_logit(&[0, 2]) - expected_logit).abs() < 1e-12);

        let eval_ll = |logits: &[(f64, bool)], temp: f64| -> f64 {
            let preds = logits_to_preds(logits, temp);
            evaluate_predictions(&preds, "test").log_loss
        };

        // Interior analytical optimum: z = +-2.0 with 80%/20% labels => T* = 2 / ln(4).
        let mut interior_logits = Vec::with_capacity(100);
        for i in 0..50 {
            interior_logits.push((2.0, i < 40));
            interior_logits.push((-2.0, i < 10));
        }
        let t_int = fit_temperature_newton(&interior_logits);
        let expected_t = 2.0 / 4.0_f64.ln();
        assert!((t_int - expected_t).abs() < 1e-5);
        assert!(eval_ll(&interior_logits, t_int) < eval_ll(&interior_logits, 1.0));
        let zs: Vec<f64> = interior_logits.iter().map(|&(z, _)| z).collect();
        let ys: Vec<bool> = interior_logits.iter().map(|&(_, y)| y).collect();
        let fast_ll = mean_log_loss_from_logits(&zs, &ys);
        assert!((fast_ll - eval_ll(&interior_logits, 1.0)).abs() < 1e-12);
        assert!(mean_log_loss_from_logits(&[], &[]).is_infinite());
        assert!(mean_log_loss_from_logits(&[f64::NAN], &[true]).is_finite());

        // Overconfident logits clamp cleanly at TEMP_MAX = 2.5 and improve log-loss.
        let mut over_logits = Vec::with_capacity(100);
        for i in 0..50 {
            over_logits.push((6.0, i < 40));
            over_logits.push((-6.0, i < 10));
        }
        let t_over = fit_temperature_newton(&over_logits);
        assert!((t_over - TEMP_MAX).abs() < 1e-6);
        assert!(eval_ll(&over_logits, t_over) < eval_ll(&over_logits, 1.0));

        // Underconfident logits clamp cleanly at TEMP_MIN = 0.5 and improve log-loss.
        let mut under_logits = Vec::with_capacity(100);
        for i in 0..50 {
            under_logits.push((0.4, i < 45));
            under_logits.push((-0.4, i < 5));
        }
        let t_under = fit_temperature_newton(&under_logits);
        assert!((t_under - TEMP_MIN).abs() < 1e-6);
        assert!(eval_ll(&under_logits, t_under) < eval_ll(&under_logits, 1.0));

        // Cold-start fallback stays finite with neutral temperature 1.0.
        let small: Vec<SparseExample> = examples.iter().take(8).cloned().collect();
        let cal_small = LogisticModel::train_auto_calibrated(4, &small, 20);
        assert!((cal_small.temperature - 1.0).abs() < 1e-12);
        assert_eq!(cal_small.calibration.method, "prior_fallback");
        let p_small = cal_small.predict_proba(&[0]);
        assert!(p_small.is_finite() && (0.0..=1.0).contains(&p_small));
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
}
