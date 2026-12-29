# Orient Sleep — 30-Day Learning Plan

**Objective:** Run a 45-second adaptive quiz for the \$25 Overnight Thermal Sleep Test that both assigns personalized credits (\$3, \$6, or \$10 off) and lets us prove after 30 days which quiz answers genuinely signal intent to buy—without letting discount personalization corrupt the answer.

---

## 1. How Discounts Are Assigned

Every first-time email claim executes a logged stochastic policy inside our Rust WASM engine and locks the result immutably on the claimant's record (`UNIQUE(email_normalized)`):

- **30% Uniform Random Holdout (`random_holdout`):** Assigns \$3 off (\$22), \$6 off (\$19), or \$10 off (\$15) with exact uniform probability (`propensity = 1/3`), independent of quiz answers. This is the unbiased ground truth for intent ranking, price elasticity, and Sample Ratio Mismatch (SRM) health checks.
- **70% Contextual Thompson-Sampling Profit Bandit (`bandit`):** Maximizes expected **net contribution per claimant**, $\theta_d \cdot (\text{Price} - \text{COGS} - d)$ (\$25 list, \$11 estimated kit COGS), rather than raw conversion rate—avoiding giving \$10 off to buyers who convert at \$3 off. A **10% internal explore floor** preserves propensity support across every tier for off-policy evaluation.
- **Ethical Pricing Guardrail (Direct Feature Exclusion):** Verified via direct feature exclusion (clinical answers never enter pricing logic): sleep symptoms (`Q1` disruption, `Q2` adaptive branch, `Q4` frequency) are excluded from the pricing policy, while only commercial context (`Q3`, `Q5`, `Q6`, `Q7`) informs allocation—checked exhaustively across all $4^7 = 16,384$ answer paths in `orion-stats` (guarantees input exclusion rather than statistical independence through commercial proxies).
- **Anti-Gaming Lock:** Retakes with the same normalized email return the original code, discount, arm, and propensity (`is_retake_return = true`). Completing all 7 questions is enforced server-side before claiming, and one attempt cannot farm multiple emails (`409 Conflict`).

---

## 2. What We Record (Cloudflare D1 First-Party Event Spine)

Live traffic is persisted in D1 with `is_synthetic = 0` (every analytical table enforces `is_synthetic IN (0, 1)`), strictly separated from the seeded 3,600-visitor 30-day sandbox cohort computed deterministically in WASM memory (`is_synthetic = true`) with zero D1 bloat:

1. **Ad Attribution (`v2_visitors`):** First-touch `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `ad_id`, and `referrer` carried intact through checkout.
2. **Branch-Aware Funnel, Latency & Micro-Telemetry (`v2_question_exposures`, `v2_events`):** Logs `shown`, `answered`, or `bypassed_by_branch` plus per-step latency across Q2's four adaptive branches (`heat_trap`, `wake_3am`, `sleep_onset`, `morning_fog`)—switching Q1 resets Q2 cleanly—plus `POST /api/event` capturing 6 allowlisted non-PII onboarding events (`preview_pattern_tapped`, `result_heatmap_tapped`, `result_details_toggled`, `partner_link_shared`, `offer_code_copied`, `checkout_page_viewed`).
3. **Zero-PII Sleep Briefs & Team Readouts (`v2_ai_results`):** Stores each brief shown on `/result`—ultra-short, answer-grounded copy from `claude-haiku-4-5-20251001` (`~1–2s`, `max_tokens: 420`, `12s` timeout; switched from `claude-sonnet-4-6` after Cloudflare Observability logs caught it hitting the prior 8.5s Worker timeout) or deterministic thermoregulation rules after runtime `is_safe_brief` non-diagnostic screening, rendered alongside the bespoke 16-slot Sleep-Stage × Bed-Heat interactive risk map. Authenticated `POST /api/team/ai-memo` adds an on-demand 3-bullet Claude executive readout on `/team` from aggregate metrics only. Zero email or PII is ever sent to any LLM.
4. **Offers, Propensity & Policy Snapshots (`v2_offers`, `v2_policy_snapshots`):** Records code, discount, arm, policy version, Monte Carlo conditional propensity (4,000 draws), exploration flag, and periodic bandit refit snapshots.
5. **Email Outbox & Atomic Orders (`v2_email_jobs`, `v2_orders`, `v2_events`):** Welcome code emails (including the Sleep Brief) and opt-in 48-hour reminders sent via Resend from `noreply@orientsleep.com` (inbound replies rejected by the Worker `email()` handler; prefetch-safe `GET` / mutating `POST` one-click unsubscribe), plus atomic single-use Stripe Test-Mode orders (`UNIQUE(offer_id)`, `UNIQUE(email_normalized)`).

---

## 3. What We CAN Conclude After 30 Days

- **Price-Deconfounded Intent Signals (BH-FDR Controlled):** Price-stratified 7-day conversion on the mature 30% holdout with 95% Wilson/MOVER confidence intervals and Benjamini-Hochberg FDR $q$-values across all 40 options (within-branch for Q2)—removing bandit/price confounding from marginal intent rankings.
- **Price Elasticity & Counterfactual Policy Value:** Unbiased conversion and post-COGS net contribution at \$22, \$19, and \$15, plus 2-fold cross-fitted **IPS, SNIPS, and Doubly Robust (AIPW)** off-policy estimates with 95% Wald CIs and Kish effective sample size (subject to the adaptive/half-sample OPE caveat below).
- **Bandit Profit Lift & Experiment Integrity:** Whether the 70% bandit outperforms uniform random on net contribution per claimant, audited continuously by chi-square SRM checks on both the 30/70 arm split and 1/3–1/3–1/3 price split.
- **Onboarding Diagnostics, Info-Gain Probe Audit & Ad ROI:** Exact per-step drop-off, median latency, Shannon `info_gain_bits` (`crates/causal-engine/src/heavy_ranker.rs`), friction labels, plain-English `onboarding_summary` (median quiz time, biggest leak, highest/lowest-signal question, partner shares, heatmap taps), and full-funnel net revenue per visitor by `Source · Campaign · Ad`.
- **Multi-Task Lead Ranking & Zero-Loophole Proof:** `heavy_ranker.rs` combines positive/negative action weights (purchase, advisor booking, partner share minus opt-in unsubscribe penalty) with exponential author-diversity fatigue attenuation on unredeemed retakes; all static/WASM budgets, Rust math proofs, and isolated `workerd` + D1 invariants are locked by one command: `python3 infra/harness.py`.
- **CAC-to-Zero Engine:** Drives blended CAC toward \$0 across four levers: (1) zero-PII partner referral share loops on `/result`, `/offer`, `/receipt`, and the email footer (`utm_source=referral`, tracked end-to-end as `is_zero_cac` / `ZERO-CAC`); (2) per-ad break-even `max_cac_cents` (post-COGS net revenue per visitor) with Wilson-gated `SCALE` / `HOLD` / `PAUSE` / `ZERO-CAC` verdicts in `orion-stats`; (3) 0ms prefetched `/api/quiz/schema` (`sessionStorage`) plus UTM/referral intent mirroring on `/` to eliminate landing-to-Q1 bounce waste; and (4) Claude CAC-waste diagnosis in `POST /api/team/ai-memo` flagging which paid channel to pause, which to scale, and current zero-CAC share.

---

## 4. What We CANNOT Conclude After 30 Days (Month-2 Upgrades)

| Limit After 30 Days | Why | Month-2 Upgrade |
| :--- | :--- | :--- |
| **Predictive ≠ Causal Copy Lift** | Knowing `"This week"` converts higher does not mean nudging copy to get more clicks creates demand. | Randomize `quiz_version` (copy/order A/B) and measure end-to-end checkout lift. |
| **No \$0 Full-Price or No-Quiz Control** | Every claimed code carries a \$3/\$6/\$10 credit, so we measure relative discount elasticity, not absolute quiz incrementality. | Allocate 10% traffic to a direct-to-PDP (no quiz) or \$0-credit baseline cell. |
| **Post-Test Retention & Follow-On LTV** | A 30-day window captures \$25 kit purchases, not patch completion, 30-min Advisor outcomes, or downstream follow-on sales. | Ingest Advisor-call completion webhooks and track 90-day right-censored conversion curves. |
| **High-Order Interaction Slices** | Deep 3- or 4-way ad × branch × frequency × price cells stay underpowered in Month 1. | Upgrade discrete segment posteriors to regularized contextual logistic Thompson Sampling once sample size supports it. |
| **Adaptive / Half-Sample OPE Inference** | 2-fold cross-fit Wald CIs treat adaptively collected bandit data under an i.i.d. approximation and evaluate half-sample refits rather than the full-sample live policy. | Adopt contextual adaptive doubly robust (CADR) / martingale-weighted sequential CIs and logged full-policy replays. |
