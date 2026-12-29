# infra/

Isolated verification harness for the Cloudflare Worker, D1 schema, and Rust WASM engine.

- `verify_worker.py` — Stdlib-only 10-check isolated `wrangler dev` verifier covering `TEAM_KEY`, synthetic report caching, Q1 branch switching, stable codes, Stripe Test webhook guards, Day-1 real KPIs, prefetch-safe unsubscribe, policy refit, inbound `email()` rejection, and zero legacy copy leaks.
