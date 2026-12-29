# Cuts & Known Issues

A candid inventory of what was intentionally cut for this build and what engineering or measurement limitations remain before high-volume production launch.

## Intentional Scope Cuts

1. **Built-In Test-Mode Checkout (`PaymentGateway` Trait):**
   Checkout runs an ACID single-use test transaction (`payment_mode = "test_builtin"`) inside SQLite rather than charging real cards or triggering physical shipping fulfillment. Live Stripe billing is isolated behind the Rust `PaymentGateway` trait so swapping in Stripe PaymentIntents + webhooks is a single-module change.
2. **Single-Node SQLite WAL Instead of Managed Postgres:**
   The server uses `sqlx` on SQLite in WAL mode with `BEGIN IMMEDIATE` write locks, strict foreign keys, and `UNIQUE` constraints for zero-dependency single-node deployment. Multi-replica horizontal scaling will require migrating the `0001_init.sql` schema to PostgreSQL.
3. **Optional `TEAM_KEY` Token Auth Instead of Full RBAC/SSO on `/team`:**
   `/api/team/*` supports optional constant-time Bearer / `X-Team-Key` authentication via `TEAM_KEY` (left unset for frictionless local evaluation). Production deployment requires full SSO/RBAC and PII view auditing before exposing real customer emails.
4. **Simulated Downstream Advisor & \$2,495 System Metrics (Synthetic Only):**
   Downstream 1:1 Sleep Advisor bookings and \$2,495 Orient Sleep System purchases are modeled only inside the explicitly labeled 30-day synthetic simulation (`is_synthetic = 1`). Live traffic does not yet ingest external CRM or hardware-order webhooks.
5. **No \$0 Full-Price Arm or No-Quiz Holdout:**
   All discount tiers are \$3, \$6, or \$10 off to concentrate statistical power on pricing elasticity across active offers. Measuring absolute quiz incrementality or \$25 undiscounted conversion requires the Month-2 10% Direct-PDP / \$0-credit holdout design.

## Known Operational & Graceful-Fallback Behaviors

1. **Claude Sleep Brief Fallback (`ANTHROPIC_API_KEY`):**
   If `ANTHROPIC_API_KEY` is unset, times out (>4.5s), or fails the runtime `is_safe_brief` non-diagnostic filter, `ResultWriter` falls back seamlessly to deterministic thermoregulation rules (`result_source = "rules_fallback"`). No PII ever leaves the server for the LLM.
2. **Resend Email Preview Mode (`RESEND_API_KEY` / `MAIL_FROM`) & Webhook Fail-Closed Guard:**
   When Resend credentials or a verified sender domain are not configured, welcome code emails and 48-hour reminders log `status = "preview"` with inspectable HTML preview. When live email delivery is enabled, `/api/webhooks/resend` fails closed (`401`) unless `RESEND_WEBHOOK_SECRET` is configured and enforces Svix HMAC-SHA256 + ±300s timestamp replay protection.
3. **Edge Rate Limiting & Bot Filtering:**
   Database uniqueness prevents duplicate codes, post-claim answer tampering, and double redemptions per email, but production traffic should sit behind Cloudflare WAF / IP rate limiting + Turnstile so automated traffic cannot skew SRM ratios or exhaust LLM/email quotas.
4. **Offline Simulation Horizon & Refit Cadence:**
   On the synthetic view, `Simulate +500 Fake Visitors & Refit Bandit` appends synthetic cohorts on demand (capped at 15,000 synthetic visitors) and refreshes the cached `Arc<TeamReport>`. In production, hourly/nightly bandit refits run strictly on mature 7-day real observations (`is_synthetic = 0`), persist `policy_snapshots`, and should gate promotion on SRM `p >= 0.01`.
5. **Lead Scoring Calibration:**
   Today's Hot Leads ranking combines an empirical-Bayes calibrated logistic model trained on mature holdout cohorts with live behavioral boosts, leave-one-out reason chips, and X-style multi-action expected value (`expected_ltv_cents`). Until sufficient real 7-day conversions accumulate, weights fall back to calibrated domain priors.
