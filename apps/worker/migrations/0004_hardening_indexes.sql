-- Strictly additive, idempotent D1 hardening migration.
-- Zero table rebuilds or data mutations; safe to apply on both existing
-- production databases (where legacy stripe_webhook_health may already exist)
-- and fresh standalone/local D1 databases.

-- Enforce uniqueness across non-empty order payment references (e.g. Stripe
-- checkout session IDs and test charge references) while permitting multiple
-- rows with empty or NULL payment_ref.
CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_orders_payment_ref
    ON v2_orders(payment_ref)
    WHERE payment_ref IS NOT NULL AND payment_ref != '';

-- Ensure stripe_webhook_health exists in fresh/local D1 databases with the
-- exact column schema used by apps/worker/src/db.ts (bumpStripeWebhookHealth
-- and telemetry queries). No-op when the legacy production table already exists.
CREATE TABLE IF NOT EXISTS stripe_webhook_health (
    outcome TEXT PRIMARY KEY NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    observed_at INTEGER NOT NULL
);
