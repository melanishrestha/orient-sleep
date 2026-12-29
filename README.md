# Orient Sleep

Pure-Rust WASM causal pricing engine, Cloudflare Worker + D1 backend, and React 19 storefront for the $25 at-home overnight thermal sleep test (`https://orientsleep.com`, strictly test-mode checkout).

## Layout
- [`crates/`](crates/README.md) — Pure-Rust workspace (`causal-engine` portable Cosene experimentation/ML crate including `heavy_ranker.rs` multi-task positive/negative ranker + author-diversity fatigue attenuation + Shannon Information-Gain probe selector; `orion-core` adaptive quiz DAG & FSMs; `orion-stats` causal/bandit/L2-logistic/onboarding analyzer; `orion-wasm` `wasm32` cdylib).
- [`apps/`](apps/README.md) — React 19 + TypeScript SPA (`apps/web/`) and Cloudflare Worker + D1 + static assets runtime (`apps/worker/`).
- [`infra/`](infra/README.md) — Single-command 4-gate zero-loophole master harness (`harness.py`) and isolated Worker verifier (`verify_worker.py`).
- [`docs/`](docs/README.md) — One-page [`LEARNING_PLAN.md`](docs/LEARNING_PLAN.md) and candid [`CUTS_AND_KNOWN_ISSUES.md`](docs/CUTS_AND_KNOWN_ISSUES.md).

## Verification & Offline Benchmark
```sh
# 1. Single-command 4-gate zero-loophole harness (static/hygiene/WASM budgets, Rust tests + eval, adversarial isolated workerd + D1)
python3 infra/harness.py

# 2. Rebuild WASM after Rust edits (run before harness or deploy)
npm --prefix apps/worker run build:wasm

# 3. Direct Rust suite & deterministic offline replay benchmark (<50ms; calibration, bandit lift, SRM gate, heavy-ranker NDCG@10, info-gain probes)
cargo test --manifest-path crates/Cargo.toml --profile gate-test
cargo run --manifest-path crates/Cargo.toml --release -p causal-engine --bin eval
```

## Runtime Configuration (`apps/worker/wrangler.jsonc` + Secrets)
- `CHECKOUT_MODE`: `"stripe-test"` (official Stripe Test-Mode Checkout, `sk_test_` / `livemode: false` only; built-in simulator blocked in prod).
- `MAIL_MODE`: `"resend"` (delivers from `noreply@orientsleep.com`; inbound replies rejected by Worker `email()` handler) or `"preview"` locally.
- `RESULT_WRITER`: `"claude"` (zero-PII Sleep Brief & on-demand `POST /api/team/ai-memo` via `claude-haiku-4-5-20251001` with deterministic fallback) or `"rules_fallback"`.
- First-party onboarding telemetry: `POST /api/event` accepts 6 allowlisted non-PII events (`preview_pattern_tapped`, `result_heatmap_tapped`, `result_details_toggled`, `partner_link_shared`, `offer_code_copied`, `checkout_page_viewed`), feeding per-step `info_gain_bits` and plain-English `onboarding_summary` in `/team`.
- Secrets: `TEAM_KEY` (required Bearer/`X-Team-Key` for `/api/team/*`), `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_WEBHOOK_SECRET`, `RESEND_API_KEY`, `ANTHROPIC_API_KEY`. Optional: `RESEND_WEBHOOK_SECRET` (enables signed Resend delivery webhooks), `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY` (both required to enable Cloudflare Turnstile on `/api/offer/claim`).

See [`AGENTS.md`](AGENTS.md) for invariants and engineering rules.
