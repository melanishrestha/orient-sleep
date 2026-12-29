# infra/

Isolated verification harness for the Cloudflare Worker, D1 schema, and Rust WASM engine.

- `verify_worker.py`: Stdlib-only 11-check isolated `wrangler dev` verifier covering `TEAM_KEY`, synthetic report caching, Q1 branch switching, stable codes, Stripe Test webhook guards, Day-1 real KPIs, prefetch-safe unsubscribe, policy refit, inbound `email()` rejection, and zero legacy copy leaks.
- `verify_funnel_rules.mjs`: Bookkeeping rules in Miniflare with Stripe and Resend stubbed: people counts, retakes, saves, resume links, reminders, webhooks, checkout mode, pricing versions, CSV and the sandbox restart. `verify_worker.py` runs it.
- `verify_ai_paths.mjs`: Sleep Brief and team readout against a stub Messages API, including the rule-based wording.
