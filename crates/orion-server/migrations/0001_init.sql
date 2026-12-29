-- Phase 1 Atomic Event-Sourced & ACID Schema for Orient Sleep Funnel
-- Every analytical table enforces an explicit is_synthetic firewall (0 = real, 1 = fake/seed).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS visitors (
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
CREATE INDEX IF NOT EXISTS idx_visitors_seen ON visitors(is_synthetic, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_visitors_ad ON visitors(is_synthetic, utm_source, utm_campaign, ad_id);

CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY NOT NULL,
    email_normalized TEXT NOT NULL UNIQUE,
    first_visitor_id TEXT NOT NULL REFERENCES visitors(id),
    created_at INTEGER NOT NULL,
    reminder_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (reminder_opt_in IN (0, 1)),
    unsubscribed_at INTEGER,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_people_synth ON people(is_synthetic, created_at);

CREATE TABLE IF NOT EXISTS quiz_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    visitor_id TEXT NOT NULL REFERENCES visitors(id),
    person_id TEXT REFERENCES people(id),
    quiz_version TEXT NOT NULL DEFAULT 'v2-orion-7q',
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    last_active_at INTEGER NOT NULL,
    answers_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_json)),
    branch_key TEXT,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_attempts_visitor ON quiz_attempts(visitor_id);
CREATE INDEX IF NOT EXISTS idx_attempts_person ON quiz_attempts(person_id);
CREATE INDEX IF NOT EXISTS idx_attempts_synth_started ON quiz_attempts(is_synthetic, started_at);

-- Distinguishes shown vs answered vs bypassed_by_branch so adaptive branching never corrupts drop-off math.
CREATE TABLE IF NOT EXISTS question_exposures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id TEXT NOT NULL REFERENCES quiz_attempts(id),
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
CREATE INDEX IF NOT EXISTS idx_exposures_synth_q ON question_exposures(is_synthetic, step_index, question_key, state);

CREATE TABLE IF NOT EXISTS ai_results (
    attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES quiz_attempts(id),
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

-- Stable code invariant: email_normalized UNIQUE locks the exact first code, discount, arm, and propensity forever.
CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY NOT NULL,
    person_id TEXT NOT NULL UNIQUE REFERENCES people(id),
    email_normalized TEXT NOT NULL UNIQUE,
    first_attempt_id TEXT NOT NULL REFERENCES quiz_attempts(id),
    first_visitor_id TEXT NOT NULL REFERENCES visitors(id),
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
CREATE INDEX IF NOT EXISTS idx_offers_synth_issued ON offers(is_synthetic, issued_at);
CREATE INDEX IF NOT EXISTS idx_offers_arm ON offers(is_synthetic, arm, discount_cents);

-- Single-use checkout invariant: UNIQUE(email_normalized) and UNIQUE(offer_id) make double redemption impossible.
CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY NOT NULL,
    offer_id TEXT NOT NULL UNIQUE REFERENCES offers(id),
    person_id TEXT NOT NULL REFERENCES people(id),
    email_normalized TEXT NOT NULL UNIQUE,
    attempt_id TEXT NOT NULL REFERENCES quiz_attempts(id),
    first_visitor_id TEXT NOT NULL REFERENCES visitors(id),
    gross_cents INTEGER NOT NULL,
    discount_cents INTEGER NOT NULL,
    net_cents INTEGER NOT NULL CHECK (net_cents >= 0),
    cogs_cents INTEGER NOT NULL DEFAULT 1100,
    payment_mode TEXT NOT NULL DEFAULT 'test_builtin',
    payment_ref TEXT NOT NULL DEFAULT '',
    purchased_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_orders_synth_purchased ON orders(is_synthetic, purchased_at);

-- Immutable append-only event log powering the Visitor X-Ray timeline.
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_id TEXT NOT NULL REFERENCES visitors(id),
    person_id TEXT REFERENCES people(id),
    attempt_id TEXT REFERENCES quiz_attempts(id),
    event_type TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    occurred_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_events_person ON events(person_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_events_visitor ON events(visitor_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(is_synthetic, event_type, occurred_at);

-- Idempotent transactional outbox for Resend code emails + 48h reminders.
CREATE TABLE IF NOT EXISTS email_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    offer_id TEXT NOT NULL REFERENCES offers(id),
    person_id TEXT NOT NULL REFERENCES people(id),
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
CREATE INDEX IF NOT EXISTS idx_email_jobs_provider ON email_jobs(provider_message_id);

-- Bandit policy audit trail: snapshots how self-adjusting discounts evolve over time.
CREATE TABLE IF NOT EXISTS policy_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    policy_version TEXT NOT NULL,
    weights_json TEXT NOT NULL CHECK (json_valid(weights_json)),
    mature_observations INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_policy_synth ON policy_snapshots(is_synthetic, created_at);
CREATE INDEX IF NOT EXISTS idx_people_first_visitor ON people(first_visitor_id);
CREATE INDEX IF NOT EXISTS idx_email_jobs_offer_type ON email_jobs(offer_id, job_type, created_at);
CREATE INDEX IF NOT EXISTS idx_email_jobs_person ON email_jobs(person_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_person ON orders(person_id);
CREATE INDEX IF NOT EXISTS idx_events_synth_time ON events(is_synthetic, occurred_at, id);
