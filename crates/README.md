# crates/

Pure-Rust backend workspace containing the adaptive quiz domain, causal/bandit engine, and Axum HTTP server.

- `Cargo.toml` — Cargo workspace manifest and shared dependency pins.
- `orion-core/` — 7-question adaptive Night Audit DAG, formal FSMs (`AttemptState`, `OfferState`, `EmailJobState`), pricing floors, and runtime non-diagnostic brief guard (`is_safe_brief`).
- `orion-stats/` — De-confounded price-stratified Wilson/MOVER estimator, Chi-square SRM, contextual Thompson-Sampling profit bandit, IPS/SNIPS off-policy evaluator, X-style multi-action Hot Leads scorer, and 3,600-visitor structural simulator.
- `orion-server/` — Axum HTTP API, SQLite WAL ACID schema (`migrations/0001_init.sql`), Resend outbox/webhooks, Claude brief writer, and `/team` analytics endpoints.
- `orion-wasm/` — Pure-Rust `wasm32-unknown-unknown` cdylib exporting `orion-core` and `orion-stats` over a stateless linear-memory ABI for Cloudflare Workers.
