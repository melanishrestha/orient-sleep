# Orient Sleep — Deployment & Local Runbook

> **Hard Safety Boundary — Test-Mode Checkout Only**
> This build runs strictly in **test-mode checkout** (`checkout_mode: "test_builtin"`). **No live Stripe billing**, no real credit card charges, and no physical hardware fulfillment are wired or enabled. Never deploy over a live production release without explicit sign-off.

---

## 1. Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | No | `sqlite://orient_sleep.db?mode=rwc` (Docker: `sqlite:///data/orient_sleep.db?mode=rwc`) | SQLite connection string (WAL mode + foreign keys enabled automatically on startup). |
| `PUBLIC_ORIGIN` | Recommended | `http://127.0.0.1:8080` | Canonical public URL (e.g., `https://orientsleep.com`) used for email checkout and unsubscribe deep links. |
| `RESEND_API_KEY` | Optional | *(unset → preview mode)* | Resend API key for welcome code emails and 48-hour reminders. When unset, emails are safely logged in `email_jobs` with `status = "preview"`. |
| `MAIL_FROM` | Optional | *(unset → preview mode)* | Verified Resend sender address (e.g., `Orient Sleep <brief@orientsleep.com>`). Must be set alongside `RESEND_API_KEY` to enable live sending. |
| `RESEND_WEBHOOK_SECRET` | Required (live Resend) | *(unset)* | Svix signing secret (`whsec_...`) for `POST /api/webhooks/resend` signature and `±300s` timestamp verification. When live Resend (`RESEND_API_KEY` + `MAIL_FROM`) is enabled, webhook requests fail closed with HTTP `401` if unset. |
| `ANTHROPIC_API_KEY` | Optional | *(unset → rules fallback)* | Anthropic API key for personalized sleep briefs (anonymous quiz answers only — **never PII**). Falls back deterministically to rules if unset or timed out. |
| `TEAM_KEY` | Optional (dev) / Recommended (prod) | *(unset → open in local dev)* | Optional in local dev. When set to a non-empty value, enforces `Authorization: Bearer <TEAM_KEY>` (constant-time check; HTTP `401` otherwise) on all `/api/team/*` endpoints before SSO/RBAC is added. |
| `PORT` | No | `8080` | HTTP listen port (`0.0.0.0:$PORT`). |
| `RUST_LOG` | No | `info,sqlx=warn` | `tracing-subscriber` log filter (e.g., `info,orion_server=debug`). |
| `ANTHROPIC_MODEL` | No | `claude-sonnet-4-6` | Override Claude model identifier when `ANTHROPIC_API_KEY` is configured. |
| `STATIC_DIR` | No | `/app/static` (Docker) | Directory containing an optional prebuilt React SPA bundle for unified single-container hosting. |

---

## 2. Running Locally

### Option A: Split Dev Loop (Rust API + Vite HMR)

Terminal 1 — Rust backend (`http://127.0.0.1:8080`):
```bash
DATABASE_URL="sqlite://backend/orient_sleep.db?mode=rwc" \
PUBLIC_ORIGIN="http://127.0.0.1:5173" \
cargo run --manifest-path backend/Cargo.toml --bin orion-server
```

Terminal 2 — React + Vite dev server (`http://127.0.0.1:5173`, proxies `/api/*` → `:8080`):
```bash
npm --prefix frontend install
npm --prefix frontend run dev
```

Verify health:
```bash
curl -fsS http://127.0.0.1:8080/api/health
# {"ok":true,"service":"orient-sleep-rust","mode":"test","db_connected":true}
```

### Option B: Unified Production Container (Docker)

1. Build the React static bundle and stage it into `backend/static/` (optional — omit if hosting the SPA on Cloudflare Pages):
   ```bash
   npm --prefix frontend ci
   npm --prefix frontend run build
   rm -rf backend/static && cp -r frontend/dist backend/static
   ```
2. Build the multi-stage Rust image:
   ```bash
   docker build -t orient-sleep-backend backend/
   rm -rf backend/static
   ```
3. Run with a persistent `/data` volume for SQLite WAL files (fresh Docker named volumes inherit `10001:10001` from the image; if using a host bind mount such as `-v ./data:/data`, ensure the host directory is owned by UID/GID `10001:10001` so the non-root `orion` user can write DB/`-wal`/`-shm` files. You can also bind-mount the SPA at runtime via `-v "$PWD/frontend/dist:/app/static:ro"` provided files are world-readable):
   ```bash
   docker run --rm -p 8080:8080 \
     -v orient_sleep_data:/data \
     -e PUBLIC_ORIGIN="http://127.0.0.1:8080" \
     -e TEAM_KEY="replace-with-local-key" \
     orient-sleep-backend
   ```

---

## 3. Production Packaging & Deployment (`orientsleep.com`)

> **Important:** Run these commands only when explicitly deploying to a target preview/staging environment. Do **not** deploy over an active live release without approval.

### A. Frontend — Cloudflare Pages (`frontend/`)

1. Connect the repository (or upload `frontend/dist`) in Cloudflare Pages:
   - **Root directory:** `frontend`
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
2. Security and crawl-hygiene headers are automatically packaged from `frontend/public/_headers` into `dist/_headers`:
   - `X-Robots-Tag: noindex, nofollow, noarchive`
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: strict-origin-when-cross-origin`
   - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
   - `Cache-Control: public, max-age=31536000, immutable` on `/assets/*`
3. Proxy `/api/*` requests from the Pages origin to the backend service (via a Cloudflare Worker route or Pages Function forwarding `/api/*` to `https://api.orientsleep.com`) so browser requests remain same-origin.

### B. Backend — Fly.io (Recommended for Single-Node SQLite WAL)

Fly Volumes provide persistent local NVMe storage for SQLite WAL at `/data`:

```bash
# Run from backend/
fly launch --no-deploy --dockerfile Dockerfile --region sjc
fly volumes create orient_data --size 1 --region sjc
```

Ensure `fly.toml` (not committed in this repo) mounts `orient_data` at `/data`, sets `internal_port = 8080`, configures an HTTP healthcheck on `GET /api/health`, and keeps **exactly 1 machine** (`min_machines_running = 1`, scale count `1`) to prevent split-brain SQLite writes. Newly provisioned Fly Volumes mount as `root:root` while the container runs as non-root `orion` (UID/GID `10001:10001`), so ensure `/data` is chowned to `10001:10001` before expecting SQLite WAL writes to succeed.

Set secrets and deploy:
```bash
fly secrets set \
  PUBLIC_ORIGIN="https://orientsleep.com" \
  DATABASE_URL="sqlite:///data/orient_sleep.db?mode=rwc" \
  TEAM_KEY="<strong-random-secret>" \
  RESEND_API_KEY="<optional-resend-key>" \
  RESEND_WEBHOOK_SECRET="<required-if-resend-live-whsec-secret>" \
  MAIL_FROM="Orient Sleep <brief@orientsleep.com>" \
  ANTHROPIC_API_KEY="<optional-anthropic-key>"

fly deploy --dockerfile Dockerfile
```

### C. Backend — Google Cloud Run (Alternative)

Cloud Run works cleanly with `backend/Dockerfile` for stateless/ephemeral preview environments or single-instance deployments backed by a persistent volume (for multi-replica production, migrate `0001_init.sql` to Cloud SQL / PostgreSQL first):

```bash
gcloud run deploy orient-sleep-api \
  --source ./backend \
  --region us-east1 \
  --port 8080 \
  --min-instances 1 \
  --max-instances 1 \
  --allow-unauthenticated \
  --set-env-vars "PUBLIC_ORIGIN=https://orientsleep.com,DATABASE_URL=sqlite:///data/orient_sleep.db?mode=rwc,MAIL_FROM=Orient Sleep <brief@orientsleep.com>" \
  --set-secrets "TEAM_KEY=orient-team-key:latest,RESEND_API_KEY=orient-resend-key:latest,RESEND_WEBHOOK_SECRET=orient-resend-webhook-secret:latest,ANTHROPIC_API_KEY=orient-anthropic-key:latest"
```

> **Note:** On Cloud Run, `/data` is ephemeral in-memory storage unless a persistent volume mount is attached (and any external mount must be writable by UID/GID `10001:10001`). Use `--min-instances 1` (preventing scale-to-zero wipes) and `--max-instances 1` while running SQLite, or attach a persistent volume / migrate `0001_init.sql` to Cloud SQL / PostgreSQL for durable stateful persistence.

### D. DNS Wiring (`orientsleep.com` on Cloudflare)

1. **Apex / Preview Web (`orientsleep.com` or `<preview>.orientsleep.com`):** Attach as a Cloudflare Pages Custom Domain (orange-cloud proxied, SSL/TLS set to **Full (strict)**).
2. **Backend API (`api.orientsleep.com`):** Create a proxied `CNAME` (or `A`/`AAAA` for Fly.io) pointing to your Fly.io or Cloud Run custom domain target; enable Cloudflare WAF + Rate Limiting on `/api/*` to protect SRM ratios and LLM/email quotas.
3. **Resend Domain Authentication (optional, if `RESEND_API_KEY` + `MAIL_FROM` are enabled):** Add the Resend `SPF`, `DKIM`, and `DMARC` DNS records in Cloudflare DNS (DNS-only / gray cloud), point Resend webhooks to `https://api.orientsleep.com/api/webhooks/resend`, and set `RESEND_WEBHOOK_SECRET` to the webhook signing secret (required when live Resend is enabled).

---

## 4. Verification Smoke Checklist

```bash
# 1. Backend liveness & test-mode confirmation
curl -fsS https://api.orientsleep.com/api/health
# Expect: {"ok":true,"service":"orient-sleep-rust","mode":"test","db_connected":true}

# 2. Verify checkout remains strictly test-mode
curl -fsS https://api.orientsleep.com/api/config
# Expect: "checkout_mode":"test_builtin"

# 3. Verify Cloudflare Pages security & noindex headers
curl -fsSI https://orientsleep.com/
# Expect: X-Robots-Tag: noindex, nofollow, noarchive
#         X-Content-Type-Options: nosniff
#         Referrer-Policy: strict-origin-when-cross-origin
#         Permissions-Policy: camera=(), microphone=(), geolocation=()
```
