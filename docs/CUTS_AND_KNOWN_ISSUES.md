# Cuts & Known Issues

Candid inventory of intentional scope cuts and current operational limits.

## Intentional Scope Cuts
1. **Strictly Test-Mode Checkout (`CHECKOUT_MODE = "stripe-test"`):** Uses official Stripe Test-Mode Checkout (`sk_test_` / `livemode: false` only, verified HMAC-SHA256 webhooks) with zero live charges and zero physical fulfillment. Built-in simulated card completion is disabled in production (`400`).
2. **Shared `TEAM_KEY` Token Instead of Full SSO/RBAC:** `/api/team/*` fails closed behind constant-time `TEAM_KEY` verification and per-IP rate limiting. Production multi-operator teams should move to Cloudflare Access / SSO with per-user PII audit logging.
3. **No \$0 Full-Price Arm or No-Quiz Control:** Active discounts are \$3, \$6, or \$10 off to focus Month-1 statistical power on relative price elasticity; absolute quiz incrementality requires a Month-2 holdout cell.
4. **Estimated Kit COGS (\$11) & Seeded 30-Day Sandbox:** Margin calculations use a fixed \$11 kit COGS constant. Because live launch traffic starts near zero, `/team` includes a clearly labeled `Synthetic 30-Day Seed` (`3,600` fake visitors generated deterministically in Rust WASM) strictly isolated from `Live Real Traffic` (`is_synthetic = 0`).

## Known Limitations & Graceful Fallbacks
1. **LLM Brief Fallback (`ANTHROPIC_API_KEY`):** If Claude times out (>8.5s), errors, or fails `is_safe_brief` non-diagnostic validation, the Worker falls back seamlessly to deterministic thermoregulation rules (`result_source = "rules_fallback"`).
2. **Email Delivery & Inbound No-Reply:** Outbound welcome codes and 48-hour reminders send via Resend from `noreply@orientsleep.com` (or `preview` mode in local testing). Inbound replies to `noreply@orientsleep.com` are rejected by the Worker `email()` handler; webhook verification requires `RESEND_WEBHOOK_SECRET` when live delivery is active.
3. **Cron Reminder Cadence & Bandit Refits:** Hourly Cloudflare Cron (`scheduled()`) dispatches up to 25 due 48-hour reminders per run and refits the real-traffic bandit policy on mature 7-day observations (persisting snapshots at most every 6 hours when real data changes; manual refit available via `POST /api/team/refit`).
4. **Edge Bot Filtering:** D1 uniqueness enforces stable codes and single-use redemptions, but high-spend paid campaigns should pair this Worker with Cloudflare Turnstile / WAF rules so bot clicks cannot distort SRM checks.
5. **Cold-Start Hot Leads Priors:** Today's Hot Leads ranking trains on mature holdout observations when available and falls back to calibrated domain priors until real 7-day purchases accumulate.
