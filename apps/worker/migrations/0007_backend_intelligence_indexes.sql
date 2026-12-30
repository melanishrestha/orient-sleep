-- Additive, prod-safe indexes accelerating onboarding window functions,
-- burst deduplication, and 7-day policy refit maturity scans.
CREATE INDEX IF NOT EXISTS idx_v2_events_real_attempt_type
  ON v2_events(is_synthetic, event_type, attempt_id, occurred_at);

CREATE INDEX IF NOT EXISTS idx_v2_offers_real_issued
  ON v2_offers(is_synthetic, issued_at);
