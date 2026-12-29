# causal-engine

Domain-agnostic, zero-bloat pure-Rust causal experimentation, contextual profit Thompson-Sampling bandit, SRM promotion gate, and calibrated L2 logistic modeling engine (native + `wasm32`).

- `src/lib.rs` — Wilson 95% CIs, Chi-square SRM + `SrmPromotionGate`, Benjamini-Hochberg FDR, generic `ContextualBanditEngine`, and IPS/SNIPS/AIPW off-policy evaluation.
- `src/logistic.rs` — L2-regularized cyclic Newton-Raphson logistic trainer, per-feature log-odds attribution, and 5-fold cross-validated ROC-AUC / Brier / Log-Loss / ECE calibration.
- `src/bin/eval.rs` — Fast deterministic offline replay & autoresearch benchmark emitting machine-parseable `METRIC` lines.
