# Cuts & Known Issues

A candid inventory of what was intentionally cut for this build and what engineering or measurement limitations remain before high-volume production launch.

## Intentional Scope Cuts

1. **Built-In Test-Mode Checkout (`PaymentGateway` Trait):**
   Checkout runs an ACID single-use test transaction (`payment_mode = "test_builtin"`) inside SQLite rather than charging real cards or triggering physical shipping fulfillment. Live Stripe billing is isolated behind the Rust `PaymentGateway` trait so swapping in Stripe PaymentIntents + webhooks is a single-module change.
2. **Single-Node SQLite WAL Instead of Managed Postgres:**
   The server uses `sqlx` on SQLite in WAL mode with strict foreign keys and `UNIQUE` constraints for zero-dependency single-node deployment. Multi-replica horizontal scaling will require migrating the `0001_init.sql` schema to PostgreSQL.
3. **No Multi-User RBAC or SSO on `/team`:**
   The `/team` Growth Command Center is directly accessible without user accounts, SSO, or role-based permissions. Production deployment requires authentication, per-user authorization, and PII view auditing before exposing real customer emails.
4. **Simulated Downstream Advisor & \$2,195 System Metrics (Synthetic Only):**
   Downstream 1:1 Sleep Advisor bookings and \$2,195 Orion Sleep System purchases are modeled only inside the explicitly labeled 30-day synthetic simulation (`is_synthetic = 1`). Live traffic does not yet ingest external CRM or hardware-order webhooks.
5. **No \$0 Full-Price Arm or No-Quiz Holdout:**
   All discount tiers are \$3, \$6, or \$10 off to concentrate statistical power on pricing elasticity across active offers. Measuring absolute quiz incrementality or \$25 undiscounted conversion requires a dedicated Month 2 holdout design.

## Known Operational & Graceful-Fallback Behaviors

1. **Claude Sleep Brief Fallback (`ANTHROPIC_API_KEY`):**
   If `ANTHROPIC_API_KEY` is unset or Anthropic times out, `ResultWriter` falls back seamlessly to deterministic thermoregulation rules (`result_source = "rules_fallback"`). No PII is ever transmitted to the LLM in either mode.
2. **Resend Email Preview Mode (`RESEND_API_KEY` / `MAIL_FROM`):**
   When Resend credentials or a verified sender domain are not configured, welcome code emails and 48-hour reminders are logged in `email_jobs` with `status = "preview"` rather than sent over SMTP/HTTP. Full delivery, bounce, and complaint suppression require live Resend webhooks configured against the deployed origin.
3. **Edge Rate Limiting & Bot Filtering:**
   Database uniqueness prevents duplicate codes and double redemptions per email, but production traffic should sit behind edge WAF / IP rate limiting (e.g., Cloudflare Rate Limiting + Turnstile) so automated quiz traffic cannot skew SRM ratios or exhaust LLM/email quotas.
4. **Offline Simulation Horizon & Refit Cadence:**
   On the synthetic view, the `Simulate +500 Fake Visitors & Refit Bandit` control appends synthetic cohorts on demand so reviewers can observe Thompson-Sampling updates immediately. In production, bandit refits should run on a scheduled cadence (e.g., nightly) strictly on mature 7-day observations (`is_synthetic = 0`) with automated SRM circuit-breakers that pause policy updates if `p < 0.01`.
5. **Lead Scoring Calibration:**
   Today's Hot Leads ranking uses an interpretable calibrated logistic/additive scoring model over quiz answers and behavioral events (code application, email open/click, readiness). Until sufficient real 7-day conversions accumulate, weights rely on domain priors and synthetic calibration and should be recalibrated monthly on live holdout orders.
