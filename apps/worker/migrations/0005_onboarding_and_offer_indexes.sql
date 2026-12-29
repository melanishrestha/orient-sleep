-- Additive, prod-safe indexes and trigger closing full-table scans on v2_offers(first_attempt_id)
-- and v2_events real reports while preserving all historical production rows untouched.
CREATE INDEX IF NOT EXISTS idx_v2_offers_first_attempt
  ON v2_offers(first_attempt_id)
  WHERE is_synthetic = 0;

CREATE TRIGGER IF NOT EXISTS trg_v2_offers_unique_attempt
BEFORE INSERT ON v2_offers
WHEN NEW.is_synthetic = 0
  AND NEW.first_attempt_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM v2_offers
    WHERE first_attempt_id = NEW.first_attempt_id
      AND is_synthetic = 0
  )
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: v2_offers.first_attempt_id');
END;

CREATE INDEX IF NOT EXISTS idx_v2_events_real_type
  ON v2_events(is_synthetic, event_type, occurred_at);
