# Orient Sleep (`orient-sleep`) — Engineering & Agent Rules

## First Principles & Empirical Mandate
Own the closed-loop acquisition and causal measurement layer for Orient Sleep: every ad click, adaptive quiz tap, AI sleep brief, discount policy draw, email event, and test-mode order feeds one live context graph so the team can answer which quiz signals predict real buying intent after 30 days—and mathematically trust the answer.

**Hard scope boundaries:**
- Checkout is strictly **test-mode only** (zero live Stripe billing, zero real credit card charges, zero physical fulfillment).
- Never deploy conflicting changes over live releases without explicit approval.

1. **One live context graph:** First-touch UTM attribution (`utm_*`, `ad_id`), branch-aware `question_exposures` (`shown`, `answered`, `bypassed_by_branch`), immutable `ai_results`, locked `offers` (`arm`, `policy_version`, `propensity_score`), Resend outbox/webhooks, and atomic single-use `orders` run off one append-only event spine with a hard `is_synthetic` (`0` real vs. `1` fake/seed) firewall on every analytical table.
2. **Unhobble the system:** Eliminate bottlenecks in engineering (fast pure-Rust crates, flat modules, zero dead abstractions, shared contracts) and user experience (7-step mobile quiz under 40s, zero typing before email gate, deterministic LLM fallback, cached `/team` causal readouts).
3. **Pure Rust engine, zero bloat:** Core DAG/FSMs (`orion-core`), causal de-confounding, Chi-square SRM, contextual Thompson-Sampling profit bandit, IPS/SNIPS counterfactual evaluation, X-style multi-action Hot Leads scoring, and 3,600-visitor structural simulation (`orion-stats`) run 100% in pure Rust. Keep hot paths deterministic, panic-free, and compile-time checked.
4. **Merciless truth:** Reality is the only scoreboard—unbiased 7-day conversion on the 30% uniform random holdout (`$3 / $6 / $10` off `$25`, propensity `1/3`), expected net contribution `theta * (Price - COGS - d)`, automated SRM checks, and 95% Wilson/MOVER confidence intervals. Lead every report with misses and regressions; never hide cuts or loosen assertions.
5. **Co-CEO autonomy & parallel execution:** Fan out across bounded, non-overlapping parallel lanes over clean file surfaces; retire finished workers in waves within platform limits; report exact changed paths (times in PT, regressions first) and the highest-leverage next bottleneck.
6. **Deeper, not bigger:** Before non-trivial changes, establish specialist-grade methods from primary sources (peer-reviewed thermoregulation physiology, causal inference & bandit math, database ACID locks) and prove correctness via exhaustive property/fuzz tests and adversarial E2E hammers rather than prose.

## Autoresearch & Verification Discipline
- Isolate experimental branches cleanly from `origin/main`; never dirty or reset active checkouts.
- **Never** modify assertions, loosen tolerances, add `#[ignore]`, or delete tests to make a worse change pass.
- **Simplicity criterion:** Deleting dead files or collapsing redundant abstractions for equal or better results is always kept; brittle complexity for marginal gain is discarded.

## Engineering & Repo Rules
1. **Pure Rust core, std first:** All backend logic and statistical math live under `crates/` (`orion-core`, `orion-stats`, `orion-server`). Justify every crate dependency in `crates/Cargo.toml`.
2. **Clean replacements, intact live contracts:** Keep Rust `serde` DTOs and React TypeScript interfaces strictly aligned. Delete legacy or duplicate code in the same commit and `rg` for stale references.
3. **Non-negotiable funnel & causal invariants:**
   - **No answer–discount confounding:** Preserve the 30% uniform random holdout (`random_holdout`, `$3 / $6 / $10` off, propensity `1/3`) alongside the 70% contextual Thompson-Sampling profit bandit (`bandit`, 10% internal explore floor, margin floor >= `$4`). Clinical sleep patterns (`Q1`, `Q2`, `Q4`) never influence pricing.
   - **Strict data firewall:** Every analytical table enforces `is_synthetic IN (0, 1)`. Synthetic records are always labeled `FAKE / SEED` and never contaminate real analytics or real bandit refits.
   - **Immutable stable codes & anti-gaming:** `offers.email_normalized` is `UNIQUE`. Retakes with different answers and the same normalized email return the original code, discount, arm, and propensity while logging `retake_detected`.
   - **Race-proof single-use checkout:** Applying a code validates without burning it. Declined cards (`4000` / `0002`) preserve the code. Completing checkout burns atomically via `UNIQUE(offer_id)` and `UNIQUE(email_normalized)` (`ON CONFLICT DO NOTHING` -> `409 Conflict`).
   - **Branch-aware drop-off:** Record `shown`, `answered`, and `bypassed_by_branch` in `question_exposures` so adaptive Q2 branches never corrupt drop-off rates.
   - **Privacy & clinical safety:** Never transmit emails or PII to any LLM—only anonymous quiz choices. Enforce runtime non-diagnostic safety (`orion_core::is_safe_brief`) on every AI Sleep Brief. Preserve `X-Robots-Tag: noindex, nofollow, noarchive`.
4. **Minimal files, flat modules:** Put new code in existing modules unless clear responsibility boundaries require separation.
5. **Root layout & README maps:** Repo root holds only `crates/`, `apps/`, `infra/`, `docs/`, `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `README.md`. Each top-level folder keeps a concise `README.md` (1-sentence summary + 1 line per entry). `CLAUDE.md` and `GEMINI.md` are 1-line `@AGENTS.md` pointers.
6. **Primary sources & clean repo:** Ground copy in peer-reviewed thermoregulation science and causal math in standard estimators; keep scratch scripts, local `.db` files, and build caches out of commits.
7. **Surgical brevity:** Minimize LOC, tokens, and prose sprawl.

## Build, Test & Ship Gates
Before finishing any change, confirm **non-zero passing tests** in every crate (`running 0 tests` is a failure):
- Rust fmt: `cargo fmt --manifest-path crates/Cargo.toml --check`
- Rust clippy: `cargo clippy --manifest-path crates/Cargo.toml --workspace --all-targets -- -D warnings`
- Rust tests: `cargo test --manifest-path crates/Cargo.toml --workspace`
- Frontend strict build: `npm --prefix apps/web run build`
- Adversarial live E2E (including 20-thread concurrent checkout hammer): `python3 infra/verify_e2e.py http://127.0.0.1:8080`

## Fleet Failure Guardrails
- Always pass `--manifest-path crates/Cargo.toml` when running Cargo from repo root; confirm non-zero test counts across `orion-core`, `orion-stats`, and `orion-server`.
- Never assert brittle wall-clock ceilings inside contended unit tests; assert deterministic invariants and log timings.
- Never poll background jobs or swarm workers in `sleep` loops; use reactive wakeups.
- Keep `crates/target/`, `apps/web/node_modules/`, `apps/web/dist/`, and `*.db*` strictly gitignored.
