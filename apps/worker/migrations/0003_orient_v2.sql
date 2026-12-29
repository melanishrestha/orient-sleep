-- Purely additive Orient Sleep v2 D1 schema.
-- Namespaced with v2_ prefix so Codex's legacy production tables
-- (visits, offers, orders, events, policy_snapshots, policy_state,
--  stripe_bookings, stripe_webhook_health) remain 100% untouched and
-- instant Worker version rollback stays fully functional.

CREATE TABLE IF NOT EXISTS v2_visitors (
    id TEXT PRIMARY KEY NOT NULL,
    first_seen_at INTEGER NOT NULL,
    utm_source TEXT NOT NULL DEFAULT 'direct',
    utm_medium TEXT NOT NULL DEFAULT '',
    utm_campaign TEXT NOT NULL DEFAULT '',
    utm_content TEXT NOT NULL DEFAULT '',
    ad_id TEXT NOT NULL DEFAULT '',
    referrer TEXT NOT NULL DEFAULT '',
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_visitors_seen ON v2_visitors(is_synthetic, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_v2_visitors_ad ON v2_visitors(is_synthetic, utm_source, utm_campaign, ad_id);

CREATE TABLE IF NOT EXISTS v2_people (
    id TEXT PRIMARY KEY NOT NULL,
    email_normalized TEXT NOT NULL UNIQUE,
    first_visitor_id TEXT NOT NULL REFERENCES v2_visitors(id),
    created_at INTEGER NOT NULL,
    reminder_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (reminder_opt_in IN (0, 1)),
    unsubscribed_at INTEGER,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_people_synth ON v2_people(is_synthetic, created_at);
CREATE INDEX IF NOT EXISTS idx_v2_people_first_visitor ON v2_people(first_visitor_id);

CREATE TABLE IF NOT EXISTS v2_quiz_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    visitor_id TEXT NOT NULL REFERENCES v2_visitors(id),
    person_id TEXT REFERENCES v2_people(id),
    quiz_version TEXT NOT NULL DEFAULT 'v2-orion-7q',
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    last_active_at INTEGER NOT NULL,
    answers_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_json)),
    branch_key TEXT,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_attempts_visitor ON v2_quiz_attempts(visitor_id);
CREATE INDEX IF NOT EXISTS idx_v2_attempts_person ON v2_quiz_attempts(person_id);
CREATE INDEX IF NOT EXISTS idx_v2_attempts_synth_started ON v2_quiz_attempts(is_synthetic, started_at);

CREATE TABLE IF NOT EXISTS v2_question_exposures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id TEXT NOT NULL REFERENCES v2_quiz_attempts(id),
    step_index INTEGER NOT NULL,
    question_key TEXT NOT NULL,
    branch_key TEXT NOT NULL DEFAULT 'core',
    state TEXT NOT NULL CHECK (state IN ('shown', 'answered', 'bypassed_by_branch')),
    answer_index INTEGER,
    shown_at INTEGER,
    answered_at INTEGER,
    latency_ms INTEGER,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1)),
    UNIQUE(attempt_id, question_key)
);
CREATE INDEX IF NOT EXISTS idx_v2_exposures_synth_q ON v2_question_exposures(is_synthetic, step_index, question_key, state);

CREATE TABLE IF NOT EXISTS v2_ai_results (
    attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES v2_quiz_attempts(id),
    headline TEXT NOT NULL,
    pattern_summary TEXT NOT NULL,
    physiology_insight TEXT NOT NULL,
    patch_value TEXT NOT NULL,
    tonight_experiment TEXT NOT NULL,
    advisor_question TEXT NOT NULL,
    curve_profile TEXT NOT NULL,
    result_source TEXT NOT NULL CHECK (result_source IN ('claude', 'rules_fallback')),
    model_id TEXT NOT NULL DEFAULT '',
    prompt_version TEXT NOT NULL DEFAULT 'v1',
    created_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);

CREATE TABLE IF NOT EXISTS v2_offers (
    id TEXT PRIMARY KEY NOT NULL,
    person_id TEXT NOT NULL UNIQUE REFERENCES v2_people(id),
    email_normalized TEXT NOT NULL UNIQUE,
    first_attempt_id TEXT NOT NULL REFERENCES v2_quiz_attempts(id),
    first_visitor_id TEXT NOT NULL REFERENCES v2_visitors(id),
    code TEXT NOT NULL UNIQUE,
    discount_cents INTEGER NOT NULL CHECK (discount_cents IN (300, 600, 1000)),
    list_price_cents INTEGER NOT NULL DEFAULT 2500,
    arm TEXT NOT NULL CHECK (arm IN ('random_holdout', 'bandit')),
    policy_version TEXT NOT NULL,
    propensity_score REAL NOT NULL CHECK (propensity_score > 0.0 AND propensity_score <= 1.0),
    is_exploration INTEGER NOT NULL DEFAULT 0 CHECK (is_exploration IN (0, 1)),
    unsubscribe_token TEXT NOT NULL UNIQUE,
    issued_at INTEGER NOT NULL,
    retake_count INTEGER NOT NULL DEFAULT 0,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_offers_synth_issued ON v2_offers(is_synthetic, issued_at);
CREATE INDEX IF NOT EXISTS idx_v2_offers_arm ON v2_offers(is_synthetic, arm, discount_cents);

CREATE TABLE IF NOT EXISTS v2_orders (
    id TEXT PRIMARY KEY NOT NULL,
    offer_id TEXT NOT NULL UNIQUE REFERENCES v2_offers(id),
    person_id TEXT NOT NULL REFERENCES v2_people(id),
    email_normalized TEXT NOT NULL UNIQUE,
    attempt_id TEXT NOT NULL REFERENCES v2_quiz_attempts(id),
    first_visitor_id TEXT NOT NULL REFERENCES v2_visitors(id),
    gross_cents INTEGER NOT NULL,
    discount_cents INTEGER NOT NULL,
    net_cents INTEGER NOT NULL CHECK (net_cents >= 0),
    cogs_cents INTEGER NOT NULL DEFAULT 1100,
    payment_mode TEXT NOT NULL DEFAULT 'test_builtin',
    payment_ref TEXT NOT NULL DEFAULT '',
    purchased_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_orders_synth_purchased ON v2_orders(is_synthetic, purchased_at);
CREATE INDEX IF NOT EXISTS idx_v2_orders_person ON v2_orders(person_id);

CREATE TABLE IF NOT EXISTS v2_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_id TEXT NOT NULL REFERENCES v2_visitors(id),
    person_id TEXT REFERENCES v2_people(id),
    attempt_id TEXT REFERENCES v2_quiz_attempts(id),
    event_type TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    occurred_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_events_person ON v2_events(person_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_v2_events_visitor ON v2_events(visitor_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_v2_events_type ON v2_events(is_synthetic, event_type, occurred_at);
CREATE INDEX IF NOT EXISTS idx_v2_events_synth_time ON v2_events(is_synthetic, occurred_at, id);

CREATE TABLE IF NOT EXISTS v2_email_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    offer_id TEXT NOT NULL REFERENCES v2_offers(id),
    person_id TEXT NOT NULL REFERENCES v2_people(id),
    job_type TEXT NOT NULL CHECK (job_type IN ('welcome_code', 'reminder_48h')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'preview', 'failed', 'suppressed')),
    provider_message_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    delivered_at INTEGER,
    opened_at INTEGER,
    clicked_at INTEGER,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_email_jobs_provider ON v2_email_jobs(provider_message_id);
CREATE INDEX IF NOT EXISTS idx_v2_email_jobs_offer_type ON v2_email_jobs(offer_id, job_type, created_at);
CREATE INDEX IF NOT EXISTS idx_v2_email_jobs_person ON v2_email_jobs(person_id, created_at);

CREATE TABLE IF NOT EXISTS v2_policy_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    policy_version TEXT NOT NULL,
    weights_json TEXT NOT NULL CHECK (json_valid(weights_json)),
    mature_observations INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_v2_policy_synth ON v2_policy_snapshots(is_synthetic, created_at);

CREATE TABLE IF NOT EXISTS v2_runtime_state (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at INTEGER NOT NULL
);
