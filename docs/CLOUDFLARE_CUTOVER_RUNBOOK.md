# Orient Sleep — Cloudflare Option A Reversible Cutover Runbook

**Architecture:** Cloudflare Worker (`orient-sleep-funnel`) + Pure-Rust WASM Engine (`orion_wasm.wasm` compiled from `crates/orion-core` + `crates/orion-stats`) + D1 (`orient-sleep-funnel-test`, `v2_*` additive schema) + Workers Static Assets (`apps/web/dist`).

**Safety Invariants:**
- **Zero live billing or fulfillment:** Checkout is strictly test-mode only (`CHECKOUT_MODE = "test_builtin"`, `4242` approves once, `4000` declines without burning the code). `STRIPE_LIVE_SECRET_KEY` is never read by the Worker and remains untouched in Cloudflare secrets so rollback stays seamless.
- **Zero DNS or mail disruption:** Custom domains (`orientsleep.com`, `www.orientsleep.com`), MX/SPF/DKIM/DMARC, and `MAIL_FROM = "noreply@orientsleep.com"` (no `Reply-To`) are preserved verbatim.
- **Zero legacy D1 mutation:** Migration [`apps/worker/migrations/0003_orient_v2.sql`](../apps/worker/migrations/0003_orient_v2.sql) creates only `v2_*`-prefixed tables. Codex's existing tables (`visits`, `offers`, `orders`, `events`, `policy_snapshots`, `policy_state`, `stripe_bookings`, `stripe_webhook_health`) are untouched, so instant rollback to Codex version `ef9a07bf-a410-4ca1-942b-204ce7276054` works with zero data loss.

---

## Live Cloudflare Target (Verified Read-Only)

| Resource | Verified Value |
| :--- | :--- |
| **Account** | `Melanikshrestha@gmail.com's Account` (`126e9ae2c8ea356a21ca5f2cf95dd022`) |
| **Zone** | `orientsleep.com` (`faf252fba600c8631cc3c7c778ae61ed`, `active`) |
| **Worker** | `orient-sleep-funnel` (`orientsleep.com`, `www.orientsleep.com`) |
| **Current Live Version (Rollback Anchor)** | `ef9a07bf-a410-4ca1-942b-204ce7276054` (Deployment `51940533-a5e9-46fc-9985-dff8b825839c`, `RELEASE_ID=d841c7928ee179ce`) |
| **D1 Database (`DB`)** | `orient-sleep-funnel-test` (`3453577d-6949-4a04-9088-a69064f6d9e2`) |
| **Rate Limits** | `REQUESTS` (`28756`, 180/60s) · `CLAIMS` (`28757`, 10/60s) |
| **Cron Trigger** | `13 * * * *` (hourly reminders + real bandit refit) |
| **Preserved Secrets (never commit/overwrite)** | `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `TEAM_KEY`, `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_WEBHOOK_SECRET`, `STRIPE_LIVE_SECRET_KEY`, `STRIPE_LIVE_WEBHOOK_SECRET` *(optional: add `RESEND_WEBHOOK_SECRET` if wiring Resend webhooks)* |

---

## Step-by-Step Cutover Protocol (Coordinate With Codex Before Running)

### Phase 0 — Pre-Flight & D1 Backup
1. Confirm with Codex that no concurrent Worker deployment or D1 migration is in flight on `orient-sleep-funnel`.
2. Export a full D1 point-in-time backup before touching production D1:
   ```bash
   npx --prefix apps/worker wrangler d1 export orient-sleep-funnel-test --remote --output /tmp/d1-backup-pre-v2.sql
   ```
3. Verify the exact commit SHA matches the verified handoff bundle (`MANIFEST.json`).

### Phase 1 — Apply Purely Additive D1 Migration (Zero Impact on Live Codex Worker)
Because `0003_orient_v2.sql` creates only `v2_*` tables with `CREATE TABLE IF NOT EXISTS`, Codex's running release `d841c7928ee179ce` is completely unaffected:
```bash
npx --prefix apps/worker wrangler d1 execute orient-sleep-funnel-test --remote --file apps/worker/migrations/0003_orient_v2.sql
```
Verify legacy tables remain intact alongside new `v2_*` tables:
```bash
npx --prefix apps/worker wrangler d1 execute orient-sleep-funnel-test --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

### Phase 2 — Upload Versioned Build (0% Live Traffic — Preserves All Existing Secrets)
Build WASM + React dist, then upload a **staged version** (does NOT route production traffic yet):
```bash
npm --prefix apps/worker run build
npx --prefix apps/worker wrangler versions upload --message "Orient Sleep v2 Rust WASM + React SPA cutover"
```
Record the returned `<NEW_VERSION_ID>` and its Cloudflare Version Preview URL (`https://<NEW_VERSION_ID>-orient-sleep-funnel.melanikshrestha.workers.dev`).

> **Secret preservation check:** `wrangler versions upload` retains existing `secret_text` bindings on `orient-sleep-funnel` when not overridden. Confirm via `wrangler versions view <NEW_VERSION_ID>` that `RESEND_API_KEY`, `ANTHROPIC_API_KEY`, `TEAM_KEY`, `DB`, `REQUESTS`, and `CLAIMS` are bound before promoting traffic.

### Phase 3 — Verify Staged Version Before Cutover
Using a fictional test address (e.g. `cutover-smoke@example.test` with `MAIL_MODE=preview` or an owned test inbox):
1. `GET <PREVIEW_URL>/api/health` → `200 OK`, `{"ok":true,"service":"orient-sleep-cf-wasm","mode":"test","db_connected":true,"wasm_ready":true}`
2. `GET <PREVIEW_URL>/health` → `200 OK`, `mode:"test"` (legacy monitor compatibility)
3. `GET <PREVIEW_URL>/` → `200 OK`, `X-Robots-Tag: noindex, nofollow, noarchive`, consumer Orient Sleep storefront (zero AI/bandit/test-mode leaks)
4. Run full funnel: `POST /api/visit/start` → 7 adaptive answers → `/api/quiz/result` → `/api/offer/claim` → declined card `4000` (code preserved) → approved card `4242` (code redeemed once; retry returns `409`) → `/api/team/visitor/<email>?scope=real` (with `Authorization: Bearer <TEAM_KEY>`) shows full journey.
5. Verify `/team` `SYNTHETIC / FAKE` scope returns 3,600+ seeded fake visitors cleanly separated from real rows.

### Phase 4 — Promote Traffic (Gradual or Atomic Cutover)
```bash
# Option 1: Gradual canary (10% new / 90% Codex anchor)
npx --prefix apps/worker wrangler versions deploy \
  <NEW_VERSION_ID>@10 \
  ef9a07bf-a410-4ca1-942b-204ce7276054@90 \
  --yes

# Option 2: Full cutover (100% new version)
npx --prefix apps/worker wrangler versions deploy <NEW_VERSION_ID>@100 --yes
```
Re-run public smoke verification on `https://orientsleep.com/api/health`, `https://orientsleep.com/health`, and `https://orientsleep.com/` immediately after promotion, plus one real external inbox check (`noreply@orientsleep.com` delivery + one-click unsubscribe).

---

## Instant Rollback Procedure (<15 Seconds, Zero Data Loss)
If any issue occurs during canary or after cutover:
```bash
npx --prefix apps/worker wrangler versions deploy ef9a07bf-a410-4ca1-942b-204ce7276054@100 --yes
# Or: npx --prefix apps/worker wrangler rollback --yes
```
Because `0003_orient_v2.sql` never altered or dropped any legacy table, Codex's version `ef9a07bf-a410-4ca1-942b-204ce7276054` resumes immediately with 100% intact legacy data, DNS, email routing, and Stripe test secrets.
