-- Additive covering index for Stripe payment reference lookups on v2_orders
CREATE INDEX IF NOT EXISTS idx_v2_orders_payment_ref_synth
  ON v2_orders(payment_ref, is_synthetic);
