# crates/

Pure-Rust workspace containing the adaptive quiz domain, causal/bandit engine, and Cloudflare Workers WASM module.

- `Cargo.toml` — Workspace manifest (`gate-test` release-speed test profile + strict Clippy lints).
- `clippy.toml` — Strict panic-free production rules (`unwrap_used`/`expect_used`/`panic` denied outside tests).
- `orion-core/` — 7-question adaptive Night Audit DAG, formal FSMs, pricing floors, and runtime non-diagnostic brief guard (`is_safe_brief`).
- `orion-stats/` — De-confounded Wilson/MOVER + BH-FDR intent estimator, Chi-square SRM, contextual Thompson-Sampling profit bandit, IPS/SNIPS/AIPW evaluator, Hot Leads scorer, and 3,600-visitor structural simulator.
- `orion-wasm/` — `wasm32-unknown-unknown` cdylib exporting `orion-core` and `orion-stats` over a stateless JSON ABI for Cloudflare Workers.
