# Orient Sleep — 30-Day Learning Plan

**Goal:** Turn the 45-second Night Audit quiz into a self-improving acquisition and pricing engine for the \$25 Overnight Thermal Sleep Test—learning which sleep profiles genuinely convert, how sensitive buyers are to price, and which ad links bring profitable customers without letting personalized discounts corrupt our measurement.

---

## 1. How Discounts Are Assigned

Every first-time email claim triggers a logged stochastic split locked immutably on the claimant's record:

- **30% Uniform Random Holdout (Measurement Backbone):** Claimants receive \$3 off (\$22), \$6 off (\$19), or \$10 off (\$15) with exact uniform probability (`propensity = 1/3`). Because discount is independent of quiz answers here, this holdout is our unbiased truth set for intent ranking, price elasticity, and Sample Ratio Mismatch (SRM) health checks.
- **70% Contextual Thompson-Sampling Bandit (Profit Optimization):** Optimizes expected **net contribution per claimant**, $\theta_d \cdot (\text{Price} - \text{COGS} - d)$ (\$25 list price, \$11 estimated COGS), rather than raw conversion rate—avoiding giving \$10 off to buyers who convert at \$3 off. A **10% internal exploration floor** keeps every arm sampled under seasonality and guarantees exact propensity support for off-policy evaluation.
- **Ethical Pricing Guardrail:** Clinical sleep symptoms (`Q1` disruption, `Q2` adaptive branch details, `Q4` frequency) **never** raise price; only commercial context (`Q3`, `Q5`, `Q6`, `Q7`) informs discount allocation.
- **Immutable First-Claim Lock:** Enforced by `UNIQUE(email_normalized)` on `offers` plus post-claim attempt locking. Retaking the quiz with the same email always returns the original code, discount, arm, and propensity.

---

## 2. What We Record (First-Party Event Log)

Every table enforces an `is_synthetic` firewall (`0 = real`, `1 = seeded simulation`) inside SQLite WAL with `BEGIN IMMEDIATE` write locks:

1. **Ad Attribution (`visitors`):** First-touch `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `ad_id`, and `referrer`.
2. **Branch-Aware Exposures (`question_exposures`):** Logs `shown`, `answered`, or `bypassed_by_branch` plus latency for every step, isolating Q2's four branches (`heat_trap`, `wake_3am`, `sleep_onset`, `morning_fog`). A 30-minute idle threshold separates active sessions from drops.
3. **Zero-PII AI Sleep Briefs (`ai_results`):** Stores the exact brief shown (Claude Sonnet 4.6 or deterministic thermoregulation fallback) after a runtime non-diagnostic filter. Zero email or contact PII ever leaves the server for the LLM.
4. **Offer, Propensity & Policy Audit (`offers`, `policy_snapshots`):** Logs exact `code`, `discount_cents`, `arm`, `policy_version`, Monte Carlo `propensity_score`, exploration flag, and periodic bandit snapshots.
5. **Email Outbox & Atomic Orders (`email_jobs`, `orders`, `events`):** Idempotent Resend jobs for welcome codes and opt-in 48-hour reminders (with Svix ±300s replay-checked webhooks and one-click RFC 8058 unsubscribe), single-use `UNIQUE(offer_id)` / `UNIQUE(email_normalized)` test-mode checkout, and append-only `events` for Visitor X-Ray.

---

## 3. What We CAN Conclude After 30 Days

- **De-Confounded Predictive Intent (BH-FDR Controlled):** Price-stratified 7-day conversion on the mature 30% holdout with 95% MOVER-Wilson CIs and **Benjamini-Hochberg FDR $q$-values** across all 40 options—flagging where naive overall conversion is distorted by the bandit.
- **Price Elasticity & Counterfactual Policy Value:** Unbiased conversion and post-COGS net contribution across \$22, \$19, and \$15, plus 2-fold cross-fitted **IPS, SNIPS, and Doubly Robust (AIPW)** counterfactual policy evaluation with 95% CIs and Kish ESS.
- **Bandit Profit Lift & Randomization Health:** Whether the 70% bandit beats uniform random on net contribution per claimant, audited by chi-square SRM checks on both the 30/70 arm split and 1/3–1/3–1/3 random price split.
- **Exact Funnel, Branch & Ad Link Quality:** Per-question/branch drop-off, median latency, and full-funnel net revenue per visitor + buyer intent index per `Source · Campaign · Ad`.

---

## 4. What We CANNOT Conclude After 30 Days — & Month-2 Fix Roadmap

| 30-Day Limit (Cannot Conclude Yet) | Why | Month-2 Upgrade Path |
| :--- | :--- | :--- |
| **Predictive Intent ≠ Causal Copy Effect** | `"This week"` predicts purchase; nudging copy to get more clicks doesn't create demand. | Randomize `quiz_version` (A/B test copy/order) and measure end-to-end checkout lift. |
| **No \$0 Full-Price or No-Quiz Control** | Every code gives \$3/\$6/\$10 off, so we measure relative pricing lift, not absolute quiz ROI. | Allocate 10% traffic to Direct-to-PDP (no quiz) and/or a \$0-discount full-price baseline cell. |
| **Downstream \$2,495 System LTV** | Late-month buyers haven't finished patch wear → 30-min Advisor call → \$2,495 System purchase. | Ingest 5-day Advisor-call surrogate LTV + 90-day Kaplan-Meier right-censored survival tracking. |
| **Sparse 3- & 4-Way Slices** | Deep ad × Q2 branch × frequency × price cells stay underpowered in Month 1. | Already live: **BH-FDR** + **Doubly Robust AIPW**; Month 2 upgrades discrete segments to regularized logistic Thompson Sampling. |
