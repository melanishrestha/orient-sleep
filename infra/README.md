# infra/

Isolated verification harness for the Cloudflare Worker, D1 schema, and Rust WASM engine.

- `verify_worker.py`: Stdlib-only 11-check isolated `wrangler dev` verifier covering `TEAM_KEY`, synthetic report caching, Q1 branch switching, stable codes, Stripe Test webhook guards, Day-1 real KPIs, prefetch-safe unsubscribe, policy refit, inbound `email()` rejection, and zero legacy copy leaks.
- `verify_funnel_rules.mjs`: Bookkeeping rules in Miniflare with Stripe and Resend stubbed: people counts, retakes, saves, resume links, reminders, webhooks, checkout mode, pricing versions, CSV and the sandbox restart. `verify_worker.py` runs it.
- `verify_ai_paths.mjs`: Sleep Brief and team readout against a stub Messages API, including the rule-based wording.

## Independent report checks

`verify_worker.py` reads its isolated SQLite fixture in read-only mode after the first purchase and again after bulk seeding. `report_math.py` recomputes daily counts, seven-day profit and conversion, arm and price splits, Wilson intervals, answer comparisons, multiple-testing adjustments, daily evidence bounds, discount winners and acquisition decisions. The Python checks use only the standard library.

For a separate engine run, pipe newline-delimited JSON into `python3 infra/verify_report_math.py`. Each line must contain a `payload` with the original engine visits, exposures, offers and orders and a `report` with the corresponding unwrapped result. Use isolated test fixtures with one scope per line. The verifier exits unsuccessfully on missing input or any discrepancy.

## Acceptance fixture

With dependencies present in both apps, run from the repository root.

```sh
npm --prefix apps/web run build
node infra/fixture_server.mjs --port 8990 --seed empty
```

Open http://127.0.0.1:8990/ or `/team` with test key `fixture-team-key` (API header `X-Team-Key`). Miniflare serves the built assets with the Worker's headers and SPA fallback. The fixture removes remote font links, disables Turnstile, previews mail and intercepts all Worker fetches locally. Use **Pay (test)** to send a signed test webhook. Add `--claude-stub` for local Claude responses instead of rule-based copy.

Choose `empty` (default), `landing-100-10-5`, `sparse` (19/20/0 mature random offers), `srm-fail` (60/20/20 random offers and 233 bandit offers), `sim-21` (next steps are 22 and 1), or `two-offers` (prints both offer links). Only the private seed client fixes pricing draws. The two mature seeds backdate visits by eight days.

Wait for `Ready` before testing. `GET /__fixture/state` returns the seed and table counts. `POST /__fixture/reset` clears local data and sessions and reruns the seed with fresh codes. Restart for a new temporary D1. Browser storage survives either reset.

After the web build, run `node infra/verify_browser_acceptance.mjs` with Chrome installed (or set `CHROME_PATH`).
It starts and stops isolated fixtures on free ports for offer switching, interrupted saves, test checkout, the simulation cap and dashboard labels.
Each passing group prints `ok`. Any failure, including a known TODO, exits nonzero.
