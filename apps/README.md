# apps/

Frontend applications consuming the Rust HTTP API.

- `web/` — React 19 + TypeScript + Vite SPA serving the phone-first Orient Sleep consumer funnel (`/`, `/quiz`, `/result`, `/offer`, `/checkout`, `/receipt`, `/unsubscribe/:token`) and the `/team` Growth Command Center.
- `worker/` — Cloudflare Worker + Rust WASM + D1 (`v2_*` additive schema) + Workers Static Assets deployment adapter and credential-free handoff packager.
