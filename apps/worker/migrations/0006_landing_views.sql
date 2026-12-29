-- Additive, idempotent. Anonymous landing page counter for real traffic only: one row per hour and
-- ad source, with no visitor id, IP address or any other personal detail. Before this table a visit
-- was only recorded when somebody pressed Start, so people who left the landing page were invisible.
CREATE TABLE IF NOT EXISTS v2_landing_views (
    hour_start INTEGER NOT NULL,
    utm_source TEXT NOT NULL DEFAULT 'direct',
    views INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (hour_start, utm_source)
) WITHOUT ROWID;
