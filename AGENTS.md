# Orient Sleep (`orient-sleep`) — Engineering & Agent Rules

## Purpose & Hard Boundaries
Build a closed-loop acquisition and causal measurement funnel for the $25 Orient Sleep at-home overnight thermal test so the team can assign personalized discounts ($3 / $6 / $10 off) and prove after 30 days which quiz answers genuinely predict buying intent.

- **Test-mode checkout only:** Never charge live cards (`livemode: false` / `sk_test_` only) or ship physical hardware.
- **No fabricated metrics:** Never mix synthetic (`is_synthetic = 1`) and real (`is_synthetic = 0`) records, and never display unverified downstream hardware pricing.
- **Simplicity first:** One source of truth per concept. Prefer deleting dead code, branches, and abstractions over layering patches.

## Non-Negotiable Invariants
1. **De-confounded pricing:** 30% uniform random holdout (`random_holdout`, `$3/$6/$10` at exact propensity `1/3`) + 70% contextual Thompson-Sampling profit bandit (`bandit`, 10% internal explore floor, net margin floor >= `$4`). Clinical sleep symptoms (`Q1`, `Q2`, `Q4`) never affect pricing—formally verified across all $4^7 = 16,384$ answer paths.
2. **Immutable stable codes:** `v2_offers.email_normalized` is `UNIQUE`. First-claim offer, code, arm, and propensity stay locked forever; retakes return the original code and log `retake_detected`; double-submits do not inflate retake counts.
3. **Race-proof single-use checkout:** Applying a code validates without burning it. Stripe test webhooks enforce HMAC-SHA256 + timestamp tolerance + `livemode === false` + exact `amount_total`/`currency` match, burning atomically via `UNIQUE(offer_id)` and `UNIQUE(email_normalized)`.
4. **Branch-aware drop-off & privacy:** `v2_question_exposures` separates `shown`, `answered`, and `bypassed_by_branch` across Q2's four branches. Never send emails or PII to any LLM; validate every Sleep Brief with `orion_core::is_safe_brief`.
5. **Security & mail hygiene:** `/api/team/*` fails closed behind `TEAM_KEY` with per-IP rate limiting. `GET /api/unsubscribe/:token` is prefetch-safe read-only; `POST` mutates. Outbound mail sends from `noreply@orientsleep.com`, and the Worker `email()` handler rejects inbound replies.

## Repo Layout & Verification Gates
Root holds only `crates/`, `apps/`, `infra/`, `docs/`, `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `README.md`.

Run every gate (non-zero test counts required) before merging:
- `cargo fmt --manifest-path crates/Cargo.toml --check`
- `cargo clippy --manifest-path crates/Cargo.toml --profile gate-test --all-targets -- -D warnings`
- `cargo test --manifest-path crates/Cargo.toml --profile gate-test`
- `npm --prefix apps/web run build`
- `npm --prefix apps/worker run typecheck && npm --prefix apps/worker run dry-run`
- `python3 infra/verify_worker.py`
