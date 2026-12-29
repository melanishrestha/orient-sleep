# causal-engine

Standalone, pure-Rust, zero-bloat causal inference, contextual profit bandit, calibrated L2 logistic, and multi-task heavy-ranker crate (native + `wasm32`, `rand` + `serde` only, zero `unwrap`/`expect`/`panic`), ready for direct transfer into Cosene's `crates/` workspace.

- `src/lib.rs` — Wilson 95% CIs, chi-square SRM + `SrmPromotionGate`, Benjamini-Hochberg FDR, generic `ContextualBanditEngine`, and 2-fold cross-fitted IPS/SNIPS/AIPW off-policy evaluation.
- `src/logistic.rs` — L2-regularized Newton-IRLS (pure-Rust Cholesky) / sparse coordinate-descent logistic trainer, per-feature log-odds attribution, and K-fold ROC-AUC / Brier / Log-Loss / ECE / BSS calibration.
- `src/heavy_ranker.rs` — Multi-action `HeavyRankerScorer` with exponential repeat-exposure diversity decay and `rank_probes_by_info_gain` binary-entropy probe selector.
- `src/bin/eval.rs` — Fast deterministic offline replay benchmark emitting machine-parseable `METRIC` lines (calibration, bandit lift/regret, AIPW, SRM gate, heavy-ranker NDCG@10, probe info gain).

## Proof Commands

```bash
cargo test --manifest-path crates/Cargo.toml --profile gate-test -p causal-engine
cargo clippy --manifest-path crates/Cargo.toml --profile gate-test -p causal-engine --all-targets -- -D warnings
cargo run --manifest-path crates/Cargo.toml --release -p causal-engine --bin eval
```
