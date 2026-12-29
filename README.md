# Orient Sleep

Pure-Rust WASM causal pricing engine, Cloudflare Worker + D1 backend, and React 19 storefront for the $25 at-home overnight thermal sleep test (`https://orientsleep.com`, strictly test-mode checkout).

## Layout
- [`crates/`](crates/README.md) — Pure-Rust workspace (`causal-engine` portable Cosene experimentation/ML crate, `orion-core` adaptive quiz DAG & FSMs, `orion-stats` causal/bandit/L2-logistic analyzer, `orion-wasm` `wasm32` cdylib).
- [`apps/`](apps/README.md) — React 19 + TypeScript SPA (`apps/web/`) and Cloudflare Worker + D1 + static assets runtime (`apps/worker/`).
- [`infra/`](infra/README.md) — Isolated 10-check Worker invariant & performance verifier (`verify_worker.py`).
- [`docs/`](docs/README.md) — One-page [`LEARNING_PLAN.md`](docs/LEARNING_PLAN.md) and candid [`CUTS_AND_KNOWN_ISSUES.md`](docs/CUTS_AND_KNOWN_ISSUES.md).

## Verification & Offline Benchmark
```sh
# 1. Pure Rust workspace (strict Clippy + exhaustive 16,384-path proof + KKT/SRM/property tests)
cargo fmt --manifest-path crates/Cargo.toml --check
cargo clippy --manifest-path crates/Cargo.toml --profile gate-test --all-targets -- -D warnings
cargo test --manifest-path crates/Cargo.toml --profile gate-test

# 2. Fast Cosene autoresearch offline replay & calibration benchmark (<50ms)
cargo run --manifest-path crates/Cargo.toml --release -p causal-engine --bin eval

# 3. Rebuild WASM (required after any Rust edit) + React SPA + Worker bundle + 10-check isolated D1 suite
npm --prefix apps/worker run build:wasm
npm --prefix apps/web run build
npm --prefix apps/worker run typecheck
npm --prefix apps/worker run dry-run
python3 infra/verify_worker.py
```

## Runtime Configuration (`apps/worker/wrangler.jsonc` + Secrets)
- `CHECKOUT_MODE`: `"stripe-test"` (official Stripe Test-Mode Checkout, `sk_test_` / `livemode: false` only; built-in simulator blocked in prod).
- `MAIL_MODE`: `"resend"` (delivers from `noreply@orientsleep.com`; inbound replies rejected by Worker `email()` handler) or `"preview"` locally.
- `RESULT_WRITER`: `"claude"` (zero-PII Sleep Brief via `claude-sonnet-4-6` with deterministic fallback) or `"rules_fallback"`.
- Secrets: `TEAM_KEY` (required Bearer/`X-Team-Key` for `/api/team/*`), `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_WEBHOOK_SECRET`, `RESEND_API_KEY`, `ANTHROPIC_API_KEY`. Optional: `RESEND_WEBHOOK_SECRET` (enables signed Resend delivery webhooks), `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY` (both required to enable Cloudflare Turnstile on `/api/offer/claim`).

See [`AGENTS.md`](AGENTS.md) for invariants and engineering rules.
