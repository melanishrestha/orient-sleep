# Orient Sleep — 30-Day Learning Plan

**Goal:** Turn the 45-second Night Audit quiz into a self-improving acquisition and pricing engine for the \$25 Overnight Thermal Sleep Test—learning which sleep profiles genuinely convert, how sensitive buyers are to price, and which ad links bring profitable customers without letting personalized discounts corrupt our measurement.

---

## 1. How Discounts Are Assigned

Every first-time email claim triggers a deterministic split stored immutably on the claimant's record:

- **30% Uniform Random Holdout (Measurement Backbone):** Claimants are assigned \$3 off (\$22), \$6 off (\$19), or \$10 off (\$15) with exact uniform probability (`propensity = 1/3`). Because discount is independent of quiz answers here, this holdout is our unbiased truth set for intent ranking, price elasticity, and Sample Ratio Mismatch (SRM) health checks.
- **70% Contextual Thompson-Sampling Bandit (Profit Optimization):** Optimizes expected **net contribution per claimant**, $\theta_d \cdot (\text{Price} - \text{COGS} - d)$ with \$25 list price and \$11 estimated COGS, rather than raw conversion rate—avoiding giving away \$10 off to buyers who would have converted at \$3 off. A **10% internal exploration floor** ensures posterior updates never collapse on a single tier.
- **Ethical Pricing Guardrail:** Clinical and sleep-distress symptoms (Q1 disruption type, Q2 adaptive symptom specifics, Q4 weekly frequency) **never** raise a user's price. Only commercial context (readiness, purchase barrier, prior solutions tried) informs discount allocation.
- **Immutable First-Claim Lock:** Enforced by `UNIQUE(email_normalized)` on `offers`. Retaking the quiz with the same email always returns the original code, discount, arm, and propensity—preventing retake gaming and preserving clean intent-to-treat cohorts.

---

## 2. What We Record (First-Party Event Log)

Every record carries an explicit `is_synthetic` firewall (`0 = real`, `1 = seeded simulation`) so synthetic demos can never leak into live analytics:

1. **Ad Attribution (`visitors`):** First-touch `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `ad_id`, and `referrer`.
2. **Branch-Aware Exposures (`question_exposures`):** Logs `shown`, `answered`, or `bypassed_by_branch` plus response latency for every step, keeping Q2's four adaptive branches (`heat_trap`, `wake_3am`, `sleep_onset`, `morning_fog`) mathematically clean. A 30-minute idle threshold separates in-progress sessions from drops.
3. **Zero-PII AI Sleep Briefs (`ai_results`):** Stores the exact personalized brief shown (Claude or deterministic thermoregulation fallback). No email, name, or contact PII is ever sent to the LLM.
4. **Offer & Policy Audit Trail (`offers`, `policy_snapshots`):** Logs exact `code`, `discount_cents`, `arm`, `policy_version`, `propensity_score`, exploration flag, and periodic bandit posterior snapshots.
5. **Email Outbox & Lifecycle (`email_jobs`):** Idempotent Resend jobs for welcome code delivery and opt-in 48-hour reminders, with webhook tracking for delivered, opened, clicked, and one-click unsubscribed states.
6. **Atomic Single-Use Orders (`orders`) & Timeline (`events`):** `UNIQUE(offer_id)` and `UNIQUE(email_normalized)` prevent double redemption; append-only `events` power full visitor X-ray replay.

---

## 3. What We CAN Conclude After 30 Days

- **De-Confounded Predictive Intent per Answer:** Stratified equal-weight 7-day conversion across \$3 / \$6 / \$10 off on the 30% random holdout, with 95% Wilson/MOVER confidence intervals—revealing where naive overall conversion is distorted by the bandit giving bigger discounts to hesitant segments.
- **Price Elasticity:** How conversion rate and net contribution per claimant move across \$22, \$19, and \$15 on mature (7+ day) holdout cohorts.
- **Bandit Profit Lift:** Whether the 70% contextual bandit beats uniform random pricing on net contribution per claimant, validated alongside chi-square SRM checks on both the 30/70 arm split and 1/3–1/3–1/3 random price split.
- **Exact Funnel & Branch Drop-Off:** Where visitors stall across all 7 questions and each of the 4 Q2 adaptive branches, plus median time per question.
- **Full-Funnel Ad Link Quality:** Visits, quiz completion, email capture, 7-day orders, average discount given, net revenue per visitor, and buyer intent index per `Source · Campaign · Ad`.

---

## 4. What We CANNOT Conclude After 30 Days

- **Predictive Intent ≠ Causal Question Effect:** Knowing "Ready this week" buyers convert 3× higher does not mean rewriting quiz copy to elicit that answer creates new demand.
- **No \$0 Full-Price or No-Quiz Control:** Without a \$25 full-price cell or a direct-to-checkout control without the quiz, we measure *relative* lift across \$3 / \$6 / \$10 off and bandit vs. random—not absolute quiz incrementality or undiscounted baseline demand.
- **Downstream \$2,195 Orion Sleep System LTV:** Thirty days is too short for late-month test kit buyers to ship, wear the patch, complete a 1:1 Sleep Advisor review, and purchase the \$2,195 system. Any Advisor or System figures shown in the synthetic view are explicitly simulated placeholders.
- **Fine-Grained 4-Way Interactions:** High-order slices (specific ad creative × Q2 branch × frequency × discount tier) remain underpowered after one month and should be treated as directional hypotheses for Months 2–3.
