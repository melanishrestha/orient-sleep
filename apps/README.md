# apps/

Frontend React SPA and Cloudflare Workers edge backend.

- `web/` — React 19 + TypeScript + Vite SPA serving the consumer funnel (`/`, `/quiz`, `/result`, `/offer`, `/checkout`, `/receipt`, `/unsubscribe/:token`) and the Cosene-style `/team` Insights workspace.
- `worker/` — Cloudflare Worker + Rust WASM + D1 (`v2_*` schema) + Workers Static Assets runtime, Stripe Test Checkout webhooks, Resend mail/webhooks, and inbound `noreply@orientsleep.com` rejection.
