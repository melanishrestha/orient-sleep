# crates/

Pure-Rust workspace containing the portable Cosene-ready causal engine, adaptive quiz domain, statistical analysis, and Cloudflare Workers WASM module.

- `Cargo.toml` — Workspace manifest (`gate-test` optimized test profile + strict panic-free Clippy lints).
- `clippy.toml` — Strict panic-free production rules (`unwrap_used`/`expect_used`/`panic` denied outside tests).
- `causal-engine/` — Portable, domain-agnostic pure-Rust causal inference, contextual profit Thompson-Sampling bandit, SRM promotion gate, L2 Newton-Raphson logistic trainer with 5-fold CV calibration, AIPW evaluator, and Cosene `METRIC` offline replay binary.
- `orion-core/` — 7-question adaptive Night Audit DAG, formal FSMs, pricing floors, and runtime non-diagnostic brief guard (`is_safe_brief`).
- `orion-stats/` — Orient Sleep causal analyzer, 3,600-visitor structural simulator, and calibrated L2 logistic Hot Leads ranker built directly on `causal-engine`.
- `orion-wasm/` — `wasm32-unknown-unknown` cdylib exporting `orion-core`, `orion-stats`, and SRM-gated refits over a stateless JSON ABI for Cloudflare Workers.
