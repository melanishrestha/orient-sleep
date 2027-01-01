-- Covering indexes for live telemetry and per-visitor event caps, plus drop duplicate indexes from 0003 and 0005
CREATE INDEX IF NOT EXISTS idx_v2_email_jobs_synth_status
  ON v2_email_jobs(is_synthetic, status);

CREATE INDEX IF NOT EXISTS idx_v2_events_visitor_type
  ON v2_events(visitor_id, event_type, is_synthetic);

DROP INDEX IF EXISTS idx_v2_events_real_type;
DROP INDEX IF EXISTS idx_v2_offers_real_issued;
