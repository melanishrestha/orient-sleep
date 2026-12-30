# infra/

Isolated verification harness for the Cloudflare Worker, D1 schema, and Rust WASM engine.

- `verify_worker.py`: Stdlib-only 11-check isolated `wrangler dev` verifier covering `TEAM_KEY`, synthetic report caching, Q1 branch switching, stable codes, Stripe Test webhook guards, Day-1 real KPIs, prefetch-safe unsubscribe, policy refit, inbound `email()` rejection, and zero legacy copy leaks.
- `verify_funnel_rules.mjs`: Bookkeeping rules in Miniflare with Stripe and Resend stubbed: people counts, retakes, saves, resume links, reminders, webhooks, checkout mode, pricing versions, CSV and the sandbox restart. `verify_worker.py` runs it.
- `verify_ai_paths.mjs`: Sleep Brief and team readout against a stub Messages API, including the rule-based wording.

## Independent report checks

`verify_worker.py` reads its isolated SQLite fixture in read-only mode after the first purchase and again after bulk seeding. `report_math.py` recomputes daily counts, seven-day profit and conversion, arm and price splits, Wilson intervals, answer comparisons, multiple-testing adjustments, daily evidence bounds, discount winners and acquisition decisions. The Python checks use only the standard library.

For a separate engine run, pipe newline-delimited JSON into `python3 infra/verify_report_math.py`. Each line must contain a `payload` with the original engine visits, exposures, offers and orders and a `report` with the corresponding unwrapped result. Use isolated test fixtures with one scope per line. The verifier exits unsuccessfully on missing input or any discrepancy.
