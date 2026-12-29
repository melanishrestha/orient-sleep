# infra/

Container packaging, deployment runbook, and adversarial end-to-end verification (strictly test-mode checkout).

- `Dockerfile` — Multi-stage non-root Rust release build (`orion-server`) with optional static SPA serving and `/api/health` check.
- `.dockerignore` — Build context exclusions for Rust targets, local SQLite databases, and secrets.
- `DEPLOY.md` — Local and cloud hosting runbook (`orientsleep.com` DNS, env vars, Resend/Claude wiring, test-mode boundary).
- `verify_e2e.py` — Stdlib-only 8-suite adversarial E2E harness including a 20-thread concurrent checkout race hammer.
