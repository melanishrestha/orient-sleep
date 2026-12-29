# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Orient Sleep — Production Multi-Stage Rust Container (Test-Mode Checkout Only)
#
# Build from repo root:
#   npm --prefix apps/web run build
#   docker build -f infra/Dockerfile -t orient-sleep .
#
# Override Rust toolchain if pinning an exact version (keep Bookworm to match
# runtime glibc; Rust 1.87+ required for usize::is_multiple_of):
#   docker build -f infra/Dockerfile --build-arg RUST_IMAGE=rust:1.87-slim-bookworm -t orient-sleep .
# -----------------------------------------------------------------------------

ARG RUST_IMAGE=rust:1-slim-bookworm

FROM ${RUST_IMAGE} AS builder

WORKDIR /app

# C toolchain required to compile bundled libsqlite3-sys and ring crates.
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*

# 1. Cache dependency compilation separately from workspace sources.
COPY crates/Cargo.toml crates/Cargo.lock ./
COPY crates/orion-core/Cargo.toml orion-core/Cargo.toml
COPY crates/orion-stats/Cargo.toml orion-stats/Cargo.toml
COPY crates/orion-server/Cargo.toml orion-server/Cargo.toml

RUN mkdir -p orion-core/src orion-stats/src orion-server/src \
    && echo "pub fn _stub() {}" > orion-core/src/lib.rs \
    && echo "pub fn _stub() {}" > orion-stats/src/lib.rs \
    && echo "fn main() {}" > orion-server/src/main.rs \
    && cargo build --release --locked --bin orion-server \
    && rm -rf orion-core/src orion-stats/src orion-server/src

# 2. Build the real orion-server release binary (embeds sqlx migrations).
COPY crates/orion-core ./orion-core
COPY crates/orion-stats ./orion-stats
COPY crates/orion-server ./orion-server

RUN rm -rf target/release/deps/orion_* \
           target/release/deps/liborion_* \
           target/release/.fingerprint/orion-* \
           target/release/orion-server* \
    && cargo build --release --locked --bin orion-server \
    && strip /app/target/release/orion-server

# 3. Optionally capture built React SPA from apps/web/dist/ if present.
RUN mkdir -p /out/static
COPY apps/web /tmp/web-ctx
RUN if [ -d /tmp/web-ctx/dist ]; then cp -a /tmp/web-ctx/dist/. /out/static/; fi \
    && rm -f /out/static/_headers \
    && rm -rf /tmp/web-ctx

# -----------------------------------------------------------------------------
# Minimal Debian Bookworm runtime (non-root)
# -----------------------------------------------------------------------------
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 orion \
    && useradd --system --uid 10001 --gid orion --home-dir /app --shell /usr/sbin/nologin orion \
    && mkdir -p /app /app/static /data \
    && chown -R orion:orion /app /data

WORKDIR /app

COPY --from=builder --chown=orion:orion /app/target/release/orion-server /usr/local/bin/orion-server
COPY --from=builder --chown=orion:orion /out/static /app/static

ENV PORT=8080 \
    DATABASE_URL=sqlite:///data/orient_sleep.db?mode=rwc \
    RUST_LOG=info,sqlx=warn \
    STATIC_DIR=/app/static

VOLUME ["/data"]

USER orion

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health" > /dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/orion-server"]
