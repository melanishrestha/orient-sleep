# Orient Sleep

Pure-Rust causal growth engine and React 19 storefront for an at-home overnight thermal sleep test ($25 list, $3 / $6 / $10 personalized credits, strictly test-mode checkout).

## Layout
- [`crates/`](crates/README.md) — Rust workspace (`orion-core` adaptive quiz DAG & FSMs, `orion-stats` causal/bandit/IPS engine, `orion-server` Axum HTTP API & SQLite WAL).
- [`apps/`](apps/README.md) — React 19 + TypeScript + Vite SPA (`apps/web/`: consumer funnel + `/team` command center).
- [`infra/`](infra/README.md) — Multi-stage Rust Dockerfile, deployment runbook, and 8-suite adversarial E2E verifier (`verify_e2e.py`).
- [`docs/`](docs/README.md) — One-page [`LEARNING_PLAN.md`](docs/LEARNING_PLAN.md), [`CUTS_AND_KNOWN_ISSUES.md`](docs/CUTS_AND_KNOWN_ISSUES.md), and [`DEMO_DEFENSE_PLAYBOOK.md`](docs/DEMO_DEFENSE_PLAYBOOK.md).

## Quickstart
```sh
# 1. Verify Rust workspace (fmt, clippy -D warnings, all unit/property/fuzz tests)
cargo fmt --manifest-path crates/Cargo.toml --check
cargo clippy --manifest-path crates/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path crates/Cargo.toml --workspace

# 2. Build React SPA
npm --prefix apps/web ci && npm --prefix apps/web run build

# 3. Run unified Rust server serving API + apps/web/dist (test-mode only)
cargo run --manifest-path crates/Cargo.toml -p orion-server

# 4. Run 8-suite adversarial E2E verifier (includes 20-thread checkout race hammer)
python3 infra/verify_e2e.py http://127.0.0.1:8080
```

## Environment
- `RESEND_API_KEY` + `MAIL_FROM`: live email delivery to any address (falls back cleanly to HTML preview if unset).
- `RESEND_WEBHOOK_SECRET`: Svix HMAC-SHA256 + ±300s replay verification for `/api/webhooks/resend` (required when live email is enabled).
- `ANTHROPIC_API_KEY`: live grounded Sleep Brief via `claude-sonnet-4-6` (zero PII; falls back cleanly to deterministic thermoregulation rules if unset).
- `TEAM_KEY`: optional Bearer / `X-Team-Key` token protecting `/api/team/*` (unset = open for local evaluation).
- `PUBLIC_ORIGIN`, `DATABASE_URL`, `PORT` (defaults: `http://127.0.0.1:8080`, `sqlite://orient_sleep.db?mode=rwc`, `8080`).

See [`AGENTS.md`](AGENTS.md) for engineering invariants and verification gates.
