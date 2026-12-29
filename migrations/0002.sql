-- A missing agreement remains missing. Legacy rows cannot be read or mailed.
ALTER TABLE visits ADD COLUMN agreed_at INTEGER;
ALTER TABLE visits ADD COLUMN agreement_version TEXT;
ALTER TABLE visits ADD COLUMN revision TEXT;
ALTER TABLE visits ADD COLUMN mail_status TEXT;
ALTER TABLE offers ADD COLUMN request_key TEXT;
ALTER TABLE offers ADD COLUMN request_visit TEXT;
CREATE INDEX visits_by_agreement ON visits(agreed_at);
