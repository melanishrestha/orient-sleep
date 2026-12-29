# Cuts & Known Issues

Candid inventory of intentional scope cuts and current operational limits.

## Intentional Scope Cuts
1. **Strictly Test-Mode Checkout (`CHECKOUT_MODE = "stripe-test"`):** Uses official Stripe Test-Mode Checkout (`sk_test_` / `livemode: false` only, verified HMAC-SHA256 webhooks) with zero live charges and zero physical fulfillment. Built-in simulated card completion is disabled in production (`400`).
2. **Shared `TEAM_KEY` Token Instead of Full SSO/RBAC:** `/api/team/*` fails closed behind constant-time `TEAM_KEY` verification and per-IP rate limiting. Production multi-operator teams should move to Cloudflare Access / SSO with per-user PII audit logging.
3. **No \$0 Full-Price Arm or No-Quiz Control:** Active discounts are \$3, \$6, or \$10 off to focus Month-1 statistical power on relative price elasticity; absolute quiz incrementality requires a Month-2 holdout cell.
4. **Estimated Kit COGS (\$11) & Seeded 30-Day Sandbox:** Margin calculations use a fixed \$11 kit COGS constant. Because live launch traffic starts near zero, `/team` includes a clearly labeled `Simulated (FAKE)` 30-day cohort (`3,600` fake visitors generated deterministically in Rust WASM) strictly isolated from `Live` (`is_synthetic = 0`).

## Operational Safeguards & Remaining Enhancements
1. **LLM Brief Fallback & Per-IP Cap (`ANTHROPIC_API_KEY`):** `/api/quiz/result` is rate-limited per IP (`env.CLAIMS`) to protect Anthropic spend. If Claude times out (>8.5s), errors, or fails `is_safe_brief` non-diagnostic validation, the Worker falls back seamlessly to deterministic thermoregulation rules (`result_source = "rules_fallback"`).
2. **Email Delivery & Inbound No-Reply:** Outbound welcome codes and 48-hour reminders send via Resend from `noreply@orientsleep.com` (or `preview` mode locally). Inbound replies to `noreply@orientsleep.com` are rejected by the Worker `email()` handler; Resend webhook ingestion fails closed (`401`) unless `RESEND_WEBHOOK_SECRET` is configured.
3. **SRM-Gated Policy Refits & Cold-Start Priors:** Hourly Cloudflare Cron (`scheduled()`) dispatches up to 25 due 48-hour reminders and runs `causal-engine::SrmPromotionGate` before promoting real bandit refits (blocking promotion automatically if arm or holdout SRM fails `p < 0.01` with `n >= 30`). Hot Leads trains a joint L2-regularized Newton-Raphson logistic model with 5-fold CV calibration (`ROC-AUC`, `Brier`, `ECE`) once 30+ mature holdout observations accrue, falling back to calibrated priors before then.
4. **Bot Defense & Turnstile Hook:** Honeypot filtering (`website`), automated scanner UA blocking, and per-IP rate limits are active immediately. Full Cloudflare Turnstile server-side `siteverify` on `/api/offer/claim` activates automatically as soon as `TURNSTILE_SECRET_KEY` is added to Worker secrets (no code deploy needed).
