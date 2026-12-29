use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::LazyLock;

pub const QUIZ_VERSION: &str = "v2-orion-7q";
pub const TEST_PRICE_CENTS: i64 = 2500;
pub const ESTIMATED_COGS_CENTS: i64 = 1100;
pub const DISCOUNT_TIERS_CENTS: [i64; 3] = [300, 600, 1000];
pub const MIN_FINAL_PRICE_CENTS: i64 = 1500;
pub const MIN_NET_MARGIN_CENTS: i64 = 400;
pub const VALID_CURVE_PROFILES: [&str; 4] =
    ["heat_spike", "rem_3am", "delayed_onset", "flat_recovery"];
pub const RANDOM_HOLDOUT_PROB: f64 = 0.30;
pub const BANDIT_EXPLORE_FLOOR: f64 = 0.10;
pub const TOTAL_QUIZ_STEPS: usize = 7;

/// Margin-floor predicate (`0 <= discount`, `final_price >= 1500`, `net_margin >= 400`).
/// Distinct from the discrete checkout tier allowlist `DISCOUNT_TIERS_CENTS = [300, 600, 1000]`.
pub fn is_valid_discount_tier(discount_cents: i64) -> bool {
    if discount_cents < 0 {
        return false;
    }
    let final_price_cents = TEST_PRICE_CENTS.saturating_sub(discount_cents);
    let net_margin_cents = final_price_cents.saturating_sub(ESTIMATED_COGS_CENTS);
    final_price_cents >= MIN_FINAL_PRICE_CENTS && net_margin_cents >= MIN_NET_MARGIN_CENTS
}

/// Returns `true` iff `profile` is one of the canonical thermal curve profiles.
pub fn is_valid_curve_profile(profile: &str) -> bool {
    VALID_CURVE_PROFILES.contains(&profile)
}

// ---------------------------------------------------------------------------
// Explicit Finite State Machines & Checked Transitions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateTransitionError {
    pub machine: &'static str,
    pub from: &'static str,
    pub event: &'static str,
}

impl fmt::Display for StateTransitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "illegal {} transition from '{}' on event '{}'",
            self.machine, self.from, self.event
        )
    }
}

impl std::error::Error for StateTransitionError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Started,
    InProgress,
    Completed,
    ResultGenerated,
    OfferClaimed,
    Abandoned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AttemptEvent {
    AnswerRecorded { completed: bool },
    BriefGenerated,
    OfferClaimed,
    IdleTimedOut,
}

impl AttemptEvent {
    pub const ALL: [AttemptEvent; 5] = [
        AttemptEvent::AnswerRecorded { completed: false },
        AttemptEvent::AnswerRecorded { completed: true },
        AttemptEvent::BriefGenerated,
        AttemptEvent::OfferClaimed,
        AttemptEvent::IdleTimedOut,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AttemptEvent::AnswerRecorded { completed: false } => "answer_recorded_partial",
            AttemptEvent::AnswerRecorded { completed: true } => "answer_recorded_complete",
            AttemptEvent::BriefGenerated => "brief_generated",
            AttemptEvent::OfferClaimed => "offer_claimed",
            AttemptEvent::IdleTimedOut => "idle_timed_out",
        }
    }
}

impl AttemptState {
    pub const ALL: [AttemptState; 6] = [
        AttemptState::Started,
        AttemptState::InProgress,
        AttemptState::Completed,
        AttemptState::ResultGenerated,
        AttemptState::OfferClaimed,
        AttemptState::Abandoned,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AttemptState::Started => "started",
            AttemptState::InProgress => "in_progress",
            AttemptState::Completed => "completed",
            AttemptState::ResultGenerated => "result_generated",
            AttemptState::OfferClaimed => "offer_claimed",
            AttemptState::Abandoned => "abandoned",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, AttemptState::OfferClaimed)
    }

    /// Total checked transition function for quiz attempts.
    /// Rejects regressions from `OfferClaimed`, skipping steps to claim, and idling completed attempts.
    pub fn transition(self, event: AttemptEvent) -> Result<AttemptState, StateTransitionError> {
        let next = match (self, event) {
            (AttemptState::Started, AttemptEvent::AnswerRecorded { completed: false })
            | (AttemptState::InProgress, AttemptEvent::AnswerRecorded { completed: false })
            | (AttemptState::Abandoned, AttemptEvent::AnswerRecorded { completed: false }) => {
                Some(AttemptState::InProgress)
            }
            (AttemptState::Started, AttemptEvent::AnswerRecorded { completed: true })
            | (AttemptState::InProgress, AttemptEvent::AnswerRecorded { completed: true })
            | (AttemptState::Abandoned, AttemptEvent::AnswerRecorded { completed: true })
            | (AttemptState::Completed, AttemptEvent::AnswerRecorded { completed: true }) => {
                Some(AttemptState::Completed)
            }
            (AttemptState::Started, AttemptEvent::IdleTimedOut)
            | (AttemptState::InProgress, AttemptEvent::IdleTimedOut) => {
                Some(AttemptState::Abandoned)
            }
            (AttemptState::Completed, AttemptEvent::BriefGenerated)
            | (AttemptState::ResultGenerated, AttemptEvent::BriefGenerated) => {
                Some(AttemptState::ResultGenerated)
            }
            (AttemptState::Completed, AttemptEvent::OfferClaimed)
            | (AttemptState::ResultGenerated, AttemptEvent::OfferClaimed)
            | (AttemptState::OfferClaimed, AttemptEvent::OfferClaimed) => {
                Some(AttemptState::OfferClaimed)
            }
            // Cached Sleep Brief remains readable after offer claim without leaving terminal state.
            (AttemptState::OfferClaimed, AttemptEvent::BriefGenerated) => {
                Some(AttemptState::OfferClaimed)
            }
            _ => None,
        };
        next.ok_or(StateTransitionError {
            machine: "AttemptState",
            from: self.as_str(),
            event: event.as_str(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OfferState {
    Active,
    CodeApplied,
    PaymentDeclined,
    Redeemed,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OfferEvent {
    ApplyCode,
    PaymentDeclined,
    Redeem,
    Expire,
}

impl OfferEvent {
    pub const ALL: [OfferEvent; 4] = [
        OfferEvent::ApplyCode,
        OfferEvent::PaymentDeclined,
        OfferEvent::Redeem,
        OfferEvent::Expire,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            OfferEvent::ApplyCode => "apply_code",
            OfferEvent::PaymentDeclined => "payment_declined",
            OfferEvent::Redeem => "redeem",
            OfferEvent::Expire => "expire",
        }
    }
}

impl OfferState {
    pub const ALL: [OfferState; 5] = [
        OfferState::Active,
        OfferState::CodeApplied,
        OfferState::PaymentDeclined,
        OfferState::Redeemed,
        OfferState::Expired,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            OfferState::Active => "active",
            OfferState::CodeApplied => "code_applied",
            OfferState::PaymentDeclined => "payment_declined",
            OfferState::Redeemed => "redeemed",
            OfferState::Expired => "expired",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, OfferState::Redeemed | OfferState::Expired)
    }

    pub fn can_redeem(self) -> bool {
        matches!(
            self,
            OfferState::Active | OfferState::CodeApplied | OfferState::PaymentDeclined
        )
    }

    /// Total checked transition function for single-use offer codes.
    /// Declined payments preserve redeemability; `Redeemed` and `Expired` are strictly terminal.
    pub fn transition(self, event: OfferEvent) -> Result<OfferState, StateTransitionError> {
        let next = match (self, event) {
            (OfferState::Active, OfferEvent::ApplyCode)
            | (OfferState::CodeApplied, OfferEvent::ApplyCode)
            | (OfferState::PaymentDeclined, OfferEvent::ApplyCode) => Some(OfferState::CodeApplied),
            (OfferState::Active, OfferEvent::PaymentDeclined)
            | (OfferState::CodeApplied, OfferEvent::PaymentDeclined)
            | (OfferState::PaymentDeclined, OfferEvent::PaymentDeclined) => {
                Some(OfferState::PaymentDeclined)
            }
            (OfferState::Active, OfferEvent::Redeem)
            | (OfferState::CodeApplied, OfferEvent::Redeem)
            | (OfferState::PaymentDeclined, OfferEvent::Redeem) => Some(OfferState::Redeemed),
            (OfferState::Active, OfferEvent::Expire)
            | (OfferState::CodeApplied, OfferEvent::Expire)
            | (OfferState::PaymentDeclined, OfferEvent::Expire) => Some(OfferState::Expired),
            (OfferState::Redeemed, _) | (OfferState::Expired, _) => None,
        };
        next.ok_or(StateTransitionError {
            machine: "OfferState",
            from: self.as_str(),
            event: event.as_str(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmailJobState {
    Queued,
    Sent,
    Preview,
    Delivered,
    Opened,
    Clicked,
    Reminded,
    Failed,
    Suppressed,
    Unsubscribed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EmailJobEvent {
    SendSucceeded,
    SendPreview,
    SendFailed,
    Retry,
    Deliver,
    Open,
    Click,
    SendReminder,
    Bounce,
    Complain,
    Unsubscribe,
}

impl EmailJobEvent {
    pub const ALL: [EmailJobEvent; 11] = [
        EmailJobEvent::SendSucceeded,
        EmailJobEvent::SendPreview,
        EmailJobEvent::SendFailed,
        EmailJobEvent::Retry,
        EmailJobEvent::Deliver,
        EmailJobEvent::Open,
        EmailJobEvent::Click,
        EmailJobEvent::SendReminder,
        EmailJobEvent::Bounce,
        EmailJobEvent::Complain,
        EmailJobEvent::Unsubscribe,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            EmailJobEvent::SendSucceeded => "send_succeeded",
            EmailJobEvent::SendPreview => "send_preview",
            EmailJobEvent::SendFailed => "send_failed",
            EmailJobEvent::Retry => "retry",
            EmailJobEvent::Deliver => "deliver",
            EmailJobEvent::Open => "open",
            EmailJobEvent::Click => "click",
            EmailJobEvent::SendReminder => "send_reminder",
            EmailJobEvent::Bounce => "bounce",
            EmailJobEvent::Complain => "complain",
            EmailJobEvent::Unsubscribe => "unsubscribe",
        }
    }
}

impl EmailJobState {
    pub const ALL: [EmailJobState; 10] = [
        EmailJobState::Queued,
        EmailJobState::Sent,
        EmailJobState::Preview,
        EmailJobState::Delivered,
        EmailJobState::Opened,
        EmailJobState::Clicked,
        EmailJobState::Reminded,
        EmailJobState::Failed,
        EmailJobState::Suppressed,
        EmailJobState::Unsubscribed,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            EmailJobState::Queued => "queued",
            EmailJobState::Sent => "sent",
            EmailJobState::Preview => "preview",
            EmailJobState::Delivered => "delivered",
            EmailJobState::Opened => "opened",
            EmailJobState::Clicked => "clicked",
            EmailJobState::Reminded => "reminded",
            EmailJobState::Failed => "failed",
            EmailJobState::Suppressed => "suppressed",
            EmailJobState::Unsubscribed => "unsubscribed",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            EmailJobState::Suppressed | EmailJobState::Unsubscribed
        )
    }

    pub fn can_send_reminder(self) -> bool {
        matches!(
            self,
            EmailJobState::Sent
                | EmailJobState::Preview
                | EmailJobState::Delivered
                | EmailJobState::Opened
                | EmailJobState::Clicked
        )
    }

    /// Total checked transition function for transactional email & reminder jobs.
    /// `Suppressed` and `Unsubscribed` are strictly terminal (never reminded or retried),
    /// and `Reminded` rejects duplicate reminders.
    pub fn transition(self, event: EmailJobEvent) -> Result<EmailJobState, StateTransitionError> {
        let next = match (self, event) {
            (EmailJobState::Queued, EmailJobEvent::SendSucceeded) => Some(EmailJobState::Sent),
            (EmailJobState::Queued, EmailJobEvent::SendPreview) => Some(EmailJobState::Preview),
            (EmailJobState::Queued, EmailJobEvent::SendFailed) => Some(EmailJobState::Failed),
            (EmailJobState::Failed, EmailJobEvent::Retry) => Some(EmailJobState::Queued),

            (EmailJobState::Sent, EmailJobEvent::Deliver) => Some(EmailJobState::Delivered),
            (EmailJobState::Sent, EmailJobEvent::Open)
            | (EmailJobState::Delivered, EmailJobEvent::Open)
            | (EmailJobState::Opened, EmailJobEvent::Open) => Some(EmailJobState::Opened),
            (EmailJobState::Clicked, EmailJobEvent::Open) => Some(EmailJobState::Clicked),

            (EmailJobState::Sent, EmailJobEvent::Click)
            | (EmailJobState::Delivered, EmailJobEvent::Click)
            | (EmailJobState::Opened, EmailJobEvent::Click)
            | (EmailJobState::Clicked, EmailJobEvent::Click) => Some(EmailJobState::Clicked),

            (EmailJobState::Sent, EmailJobEvent::SendReminder)
            | (EmailJobState::Preview, EmailJobEvent::SendReminder)
            | (EmailJobState::Delivered, EmailJobEvent::SendReminder)
            | (EmailJobState::Opened, EmailJobEvent::SendReminder)
            | (EmailJobState::Clicked, EmailJobEvent::SendReminder) => {
                Some(EmailJobState::Reminded)
            }

            // Late open/click webhooks after reminder stay in Reminded to preserve no-re-remind guard.
            (EmailJobState::Reminded, EmailJobEvent::Open)
            | (EmailJobState::Reminded, EmailJobEvent::Click) => Some(EmailJobState::Reminded),

            (EmailJobState::Sent, EmailJobEvent::Bounce)
            | (EmailJobState::Delivered, EmailJobEvent::Bounce)
            | (EmailJobState::Reminded, EmailJobEvent::Bounce) => Some(EmailJobState::Failed),

            (EmailJobState::Queued, EmailJobEvent::Complain)
            | (EmailJobState::Sent, EmailJobEvent::Complain)
            | (EmailJobState::Preview, EmailJobEvent::Complain)
            | (EmailJobState::Delivered, EmailJobEvent::Complain)
            | (EmailJobState::Opened, EmailJobEvent::Complain)
            | (EmailJobState::Clicked, EmailJobEvent::Complain)
            | (EmailJobState::Reminded, EmailJobEvent::Complain)
            | (EmailJobState::Failed, EmailJobEvent::Complain) => Some(EmailJobState::Suppressed),

            (EmailJobState::Queued, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Sent, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Preview, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Delivered, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Opened, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Clicked, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Reminded, EmailJobEvent::Unsubscribe)
            | (EmailJobState::Failed, EmailJobEvent::Unsubscribe) => {
                Some(EmailJobState::Unsubscribed)
            }

            (EmailJobState::Suppressed, _) | (EmailJobState::Unsubscribed, _) => None,
            _ => None,
        };
        next.ok_or(StateTransitionError {
            machine: "EmailJobState",
            from: self.as_str(),
            event: event.as_str(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizOption {
    pub index: usize,
    pub label: String,
    pub short_tag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizQuestion {
    pub step_index: usize,
    pub key: String,
    pub branch_key: String,
    pub eyebrow: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub options: Vec<QuizOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizSchemaResponse {
    pub quiz_version: String,
    pub total_steps: usize,
    pub list_price_cents: i64,
    pub discount_tiers_cents: Vec<i64>,
    pub q1: QuizQuestion,
    pub q2_branches: BTreeMap<String, QuizQuestion>,
    pub shared_questions: Vec<QuizQuestion>,
}

pub fn branch_key_for_q1(q1_answer: usize) -> &'static str {
    match q1_answer {
        0 => "heat_trap",
        1 => "wake_3am",
        2 => "sleep_onset",
        _ => "morning_fog",
    }
}

pub fn all_branch_keys() -> [&'static str; 4] {
    ["heat_trap", "wake_3am", "sleep_onset", "morning_fog"]
}

pub fn q1_question() -> QuizQuestion {
    QuizQuestion {
        step_index: 0,
        key: "q1_disruption".into(),
        branch_key: "core".into(),
        eyebrow: "SLEEP PATTERN".into(),
        title: "What is disrupting your sleep most right now?".into(),
        subtitle: Some("Sets your follow-up question.".into()),
        options: vec![
            opt(0, "Waking up hot or sweating", "Waking hot"),
            opt(1, "Waking up during the night", "Night wake-ups"),
            opt(2, "Taking too long to fall asleep", "Slow onset"),
            opt(
                3,
                "Waking up tired after a full night",
                "Unrefreshed mornings",
            ),
        ],
    }
}

pub fn question_for_step(step_index: usize, q1_answer: Option<usize>) -> Option<QuizQuestion> {
    match step_index {
        0 => Some(q1_question()),
        1 => {
            let b = branch_key_for_q1(q1_answer.unwrap_or(0));
            Some(q2_for_branch(b))
        }
        2 => Some(QuizQuestion {
            step_index: 2,
            key: "q3_partner".into(),
            branch_key: "core".into(),
            eyebrow: "SLEEP ENVIRONMENT".into(),
            title: "Do you share your bed with a partner?".into(),
            subtitle: None,
            options: vec![
                opt(0, "No, I sleep alone", "Solo sleeper"),
                opt(
                    1,
                    "Yes, we prefer different bed temperatures",
                    "Opposite-temp couple",
                ),
                opt(
                    2,
                    "Yes, restless sleep affects my partner",
                    "Partner impacted",
                ),
                opt(3, "Yes, we prefer the same temperature", "Aligned couple"),
            ],
        }),
        3 => Some(QuizQuestion {
            step_index: 3,
            key: "q4_frequency".into(),
            branch_key: "core".into(),
            eyebrow: "FREQUENCY".into(),
            title: "How many nights a week does this happen?".into(),
            subtitle: None,
            options: vec![
                opt(0, "Less than 1 night", "<1 night/wk"),
                opt(1, "2–3 nights", "2–3 nights/wk"),
                opt(2, "4–5 nights", "4–5 nights/wk"),
                opt(3, "6–7 nights", "6–7 nights/wk"),
            ],
        }),
        4 => Some(QuizQuestion {
            step_index: 4,
            key: "q5_tried".into(),
            branch_key: "core".into(),
            eyebrow: "PRIOR SOLUTIONS".into(),
            title: "What have you already tried?".into(),
            subtitle: None,
            options: vec![
                opt(0, "Cooling sheets, fan, or lower AC", "Bedding / AC"),
                opt(
                    1,
                    "Sleep tracker (Oura, Whoop, Apple Watch)",
                    "Wearable owner",
                ),
                opt(
                    2,
                    "Mattress topper, cooling pad, or new mattress",
                    "Mattress / topper",
                ),
                opt(3, "Nothing yet", "Nothing yet"),
            ],
        }),
        5 => Some(QuizQuestion {
            step_index: 5,
            key: "q6_barrier".into(),
            branch_key: "core".into(),
            eyebrow: "TEST HESITATION".into(),
            title: "What might hold you back from a $25 one-night sleep test?".into(),
            subtitle: None,
            options: vec![
                opt(0, "Paying $25 up front", "Price / ROI"),
                opt(1, "Unsure what one night will show", "Proof skepticism"),
                opt(2, "Wearing an adhesive patch overnight", "Patch comfort"),
                opt(3, "Nothing", "No barrier"),
            ],
        }),
        6 => Some(QuizQuestion {
            step_index: 6,
            key: "q7_readiness".into(),
            branch_key: "core".into(),
            eyebrow: "TIMELINE".into(),
            title: "When are you looking to test your sleep?".into(),
            subtitle: None,
            options: vec![
                opt(0, "This week", "This week"),
                opt(1, "This month", "This month"),
                opt(2, "Comparing options first", "Comparing"),
                opt(3, "Just researching", "Researching"),
            ],
        }),
        _ => None,
    }
}

pub fn q2_for_branch(branch: &str) -> QuizQuestion {
    match branch {
        "heat_trap" => QuizQuestion {
            step_index: 1,
            key: "q2_heat_trap".into(),
            branch_key: "heat_trap".into(),
            eyebrow: "FOLLOW-UP · WAKING HOT".into(),
            title: "When do you usually get too warm?".into(),
            subtitle: None,
            options: vec![
                opt(0, "First 2 hours after bedtime", "Early night heat"),
                opt(1, "Middle of the night", "Mid-night heat"),
                opt(2, "Last hour before waking", "Pre-wake heat"),
                opt(
                    3,
                    "Sudden hot flashes or night sweats",
                    "Hot flashes / sweats",
                ),
            ],
        },
        "wake_3am" => QuizQuestion {
            step_index: 1,
            key: "q2_wake_3am".into(),
            branch_key: "wake_3am".into(),
            eyebrow: "FOLLOW-UP · NIGHT WAKE-UPS".into(),
            title: "What do you notice first when you wake up?".into(),
            subtitle: None,
            options: vec![
                opt(0, "The bed feels warm or stuffy", "Warm bed"),
                opt(1, "My mind starts racing", "Racing mind"),
                opt(2, "My partner moves or feels warm", "Partner warmth"),
                opt(3, "No clear trigger", "No clear trigger"),
            ],
        },
        "sleep_onset" => QuizQuestion {
            step_index: 1,
            key: "q2_sleep_onset".into(),
            branch_key: "sleep_onset".into(),
            eyebrow: "FOLLOW-UP · SLOW ONSET".into(),
            title: "What keeps you awake at bedtime?".into(),
            subtitle: None,
            options: vec![
                opt(0, "The bed feels too warm", "Warm bed"),
                opt(1, "Cold feet or heavy blankets", "Cold extremities"),
                opt(2, "An active mind", "Active mind"),
                opt(3, "It varies night to night", "Varies"),
            ],
        },
        _ => QuizQuestion {
            step_index: 1,
            key: "q2_morning_fog".into(),
            branch_key: "morning_fog".into(),
            eyebrow: "FOLLOW-UP · UNREFRESHED MORNINGS".into(),
            title: "When does the fatigue affect you most?".into(),
            subtitle: None,
            options: vec![
                opt(0, "The first hour after waking", "Morning inertia"),
                opt(1, "Late morning", "Late morning"),
                opt(2, "Mid-afternoon", "Mid-afternoon"),
                opt(3, "Most of the day", "Most of the day"),
            ],
        },
    }
}

pub fn quiz_schema() -> QuizSchemaResponse {
    let mut q2_branches = BTreeMap::new();
    for b in all_branch_keys() {
        q2_branches.insert(b.to_string(), q2_for_branch(b));
    }
    let shared_questions = (2..TOTAL_QUIZ_STEPS)
        .filter_map(|i| question_for_step(i, None))
        .collect();
    QuizSchemaResponse {
        quiz_version: QUIZ_VERSION.to_string(),
        total_steps: TOTAL_QUIZ_STEPS,
        list_price_cents: TEST_PRICE_CENTS,
        discount_tiers_cents: DISCOUNT_TIERS_CENTS.to_vec(),
        q1: q1_question(),
        q2_branches,
        shared_questions,
    }
}

fn opt(index: usize, label: &str, short_tag: &str) -> QuizOption {
    QuizOption {
        index,
        label: label.to_string(),
        short_tag: short_tag.to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SleepBrief {
    pub headline: String,
    pub pattern_summary: String,
    pub physiology_insight: String,
    pub patch_value: String,
    pub tonight_experiment: String,
    pub advisor_question: String,
    pub curve_profile: String,
    pub result_source: String,
    pub model_id: String,
}

pub const FORBIDDEN_MEDICAL_PHRASES: [&str; 65] = [
    "you have sleep apnea",
    "you have insomnia",
    "diagnosed with",
    "diagnosis:",
    "we diagnose",
    "prescribe",
    "medical advice",
    "cure your",
    "treats sleep apnea",
    "hipaa",
    "fda-cleared",
    "fda approved",
    "medical-grade",
    "your diagnosis is",
    "the diagnosis is",
    "we can diagnose",
    "we have diagnosed",
    "we've diagnosed",
    "orient diagnoses",
    "orient can diagnose",
    "patch diagnoses",
    "patch can diagnose",
    "diagnoses your",
    "clinically diagnosed",
    "you are an insomniac",
    "you're an insomniac",
    "cures your",
    "will cure",
    "guaranteed cure",
    "proven cure",
    "miracle cure",
    "proven treatment",
    "fda clearance",
    "fda approval",
    "fda registered",
    "fda certified",
    "fda authorized",
    "fda authorised",
    "fda listed",
    "fda compliant",
    "fda grade",
    "approved by the fda",
    "approved by fda",
    "cleared by the fda",
    "cleared by fda",
    "ce marked",
    "ce certified",
    "clinical grade",
    "hospital grade",
    "clinically proven",
    "clinically validated",
    "medically proven",
    "medically approved",
    "doctor approved",
    "physician approved",
    "clinician approved",
    "stop taking your medication",
    "stop your medication",
    "skip your medication",
    "increase your medication",
    "reduce your medication",
    "increase your dose",
    "reduce your dose",
    "double your dose",
    "lower your dose",
];

/// Claims the test cannot support: heat as the proven reason for a wake-up, invented test details, promised delivery and other brands.
pub const FORBIDDEN_OVERCLAIMS: [&str; 41] = [
    "wakes you",
    "woke you",
    "wake you",
    "waking you",
    "awakens you",
    "awakened you",
    "snaps you awake",
    "snap you awake",
    "jolts you awake",
    "jolt you awake",
    "is the cause",
    "are the cause",
    "is the culprit",
    "is to blame",
    "is behind your",
    "the cause of your",
    "the reason you wake",
    "causes your",
    "caused your",
    "causing your",
    "cause your",
    "triggers your",
    "due to heat",
    "due to bed heat",
    "because of heat",
    "because of bed heat",
    "driven by heat",
    "driven by bed heat",
    "minute advisor",
    "min advisor",
    "minute call",
    "min call",
    "will ship",
    "ships to you",
    "will be shipped",
    "will be sent",
    "we will send",
    "we'll send",
    "underarm",
    "minute by minute",
    "orion",
];

const HEAT_SUBJECTS: [&str; 10] = [
    "heat",
    "heat spike",
    "heat spikes",
    "warmth",
    "overheating",
    "temperature",
    "temperature rise",
    "warm bed",
    "hot bed",
    "warm bedding",
];

const HEAT_EFFECT_VERBS: [&str; 19] = [
    "keeps you",
    "wakes",
    "woke",
    "waking",
    "causes",
    "caused",
    "causing",
    "triggers",
    "triggered",
    "triggering",
    "breaks",
    "breaking",
    "disrupts",
    "disrupting",
    "interrupts",
    "ruins",
    "forces",
    "ends",
    "cuts",
];

const HEAT_VERB_LINKS: [&str; 7] = ["is", "are", "that", "which", "often", "likely", "probably"];

const CONDITION_CLAIMS: [&str; 51] = [
    "signs of",
    "sign of",
    "symptoms of",
    "symptom of",
    "caused by",
    "linked to",
    "you have",
    "you've got",
    "you have got",
    "you do have",
    "you likely have",
    "you probably have",
    "you clearly have",
    "you definitely have",
    "you may have",
    "you might have",
    "you could have",
    "you appear to have",
    "you seem to have",
    "you suffer from",
    "you are suffering from",
    "you're suffering from",
    "you show",
    "your",
    "diagnosis",
    "this is",
    "consistent with",
    "indicates",
    "indicate",
    "suggests",
    "suggest",
    "points to",
    "point to",
    "confirms",
    "diagnoses",
    "detects",
    "screens for",
    "tests for",
    "rules out",
    "treats",
    "will treat",
    "helps treat",
    "proven to treat",
    "cures",
    "helps cure",
    "proven to cure",
    "heals",
    "fixes",
    "reverses",
    "eliminates",
    "prevents",
];

const CONDITIONS: [&str; 20] = [
    "sleep apnea",
    "sleep apnoea",
    "apnea",
    "apnoea",
    "insomnia",
    "sleep disorder",
    "narcolepsy",
    "hypersomnia",
    "parasomnia",
    "restless leg",
    "rls",
    "circadian rhythm disorder",
    "clinical depression",
    "major depressive",
    "anxiety disorder",
    "hyperhidrosis",
    "hyperthyroid",
    "thyroid disorder",
    "menopause",
    "perimenopause",
];

const MEDICATION_DIRECTIVES: [&str; 9] = [
    "take", "taking", "try", "start", "consider", "increase", "reduce", "stop", "dose of",
];

const MEDICATIONS: [&str; 11] = [
    "melatonin",
    "sleeping pill",
    "sleeping tablet",
    "sleep aid",
    "sleep medication",
    "antihistamine",
    "antidepressant",
    "hormone therapy",
    "hormone replacement",
    "magnesium",
    "valerian",
];

const CLAIM_QUALIFIERS: [&str; 25] = [
    "a",
    "an",
    "the",
    "your",
    "some",
    "mg",
    "mg of",
    "mcg",
    "mcg of",
    "low dose",
    "mild",
    "moderate",
    "severe",
    "chronic",
    "acute",
    "classic",
    "obstructive",
    "central",
    "undiagnosed",
    "untreated",
    "sleep onset",
    "sleep maintenance",
    "a case of",
    "signs of",
    "symptoms of",
];

const FORBIDDEN_DRUG_NAMES: [&str; 14] = [
    "ambien",
    "zolpidem",
    "lunesta",
    "eszopiclone",
    "trazodone",
    "benadryl",
    "diphenhydramine",
    "doxylamine",
    "unisom",
    "zzzquil",
    "xanax",
    "lorazepam",
    "temazepam",
    "clonazepam",
];

fn screen_chars(text: &str) -> impl Iterator<Item = char> + '_ {
    text.chars()
        .map(|c| match c {
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(u32::from(c) - 0xfee0).unwrap_or(c),
            _ => c,
        })
        .flat_map(char::to_lowercase)
        .map(|c| {
            if c.is_alphanumeric() || c == ':' {
                c
            } else {
                ' '
            }
        })
}

fn is_gap(c: char) -> bool {
    c == ' ' || c == ':'
}

struct ClaimScreen {
    phrases: Vec<String>,
    heat_subjects: Vec<String>,
    heat_effect_verbs: Vec<String>,
    heat_verb_links: Vec<String>,
    condition_claims: Vec<String>,
    conditions: Vec<String>,
    medication_directives: Vec<String>,
    medications: Vec<String>,
    qualifiers: Vec<String>,
}

static CLAIM_SCREEN: LazyLock<ClaimScreen> = LazyLock::new(|| ClaimScreen {
    phrases: compact_all(&[&FORBIDDEN_MEDICAL_PHRASES[..], &FORBIDDEN_OVERCLAIMS[..]].concat()),
    heat_subjects: compact_all(&HEAT_SUBJECTS),
    heat_effect_verbs: compact_all(&HEAT_EFFECT_VERBS),
    heat_verb_links: compact_all(&HEAT_VERB_LINKS),
    condition_claims: compact_all(&CONDITION_CLAIMS),
    conditions: compact_all(&CONDITIONS),
    medication_directives: compact_all(&MEDICATION_DIRECTIVES),
    medications: compact_all(&MEDICATIONS),
    qualifiers: compact_all(&CLAIM_QUALIFIERS),
});

fn compact_all(phrases: &[&str]) -> Vec<String> {
    phrases
        .iter()
        .map(|p| screen_chars(p).filter(|c| *c != ' ').collect())
        .collect()
}

fn strip_phrase<'a>(text: &'a str, compact_phrase: &str) -> Option<&'a str> {
    compact_phrase.chars().try_fold(text, |rest, c| {
        let rest = if c == ':' {
            rest.trim_start_matches(' ')
        } else {
            rest.trim_start_matches(is_gap)
        };
        rest.strip_prefix(c)
    })
}

fn qualified_target_follows(text: &str, targets: &[String], qualifiers: &[String]) -> bool {
    let text = text.trim_start_matches(|c: char| is_gap(c) || c.is_ascii_digit());
    targets.iter().any(|t| strip_phrase(text, t).is_some())
        || qualifiers
            .iter()
            .filter_map(|q| strip_phrase(text, q))
            .any(|rest| qualified_target_follows(rest, targets, qualifiers))
}

fn contains_forbidden_claim(text: &str) -> bool {
    let screen = &*CLAIM_SCREEN;
    let claim_follows = |text: &str, claims: &[String], targets: &[String], links: &[String]| {
        claims
            .iter()
            .filter_map(|c| strip_phrase(text, c))
            .any(|rest| qualified_target_follows(rest, targets, links))
    };
    let screened: String = screen_chars(text).collect();
    let mut rest = screened.trim_start_matches(is_gap);
    while !rest.is_empty() {
        let word_end = rest.find(is_gap).unwrap_or(rest.len());
        let (word, tail) = rest.split_at(word_end);
        if FORBIDDEN_DRUG_NAMES.contains(&word)
            || screen
                .phrases
                .iter()
                .any(|p| strip_phrase(rest, p).is_some())
            || claim_follows(
                rest,
                &screen.condition_claims,
                &screen.conditions,
                &screen.qualifiers,
            )
            || claim_follows(
                rest,
                &screen.medication_directives,
                &screen.medications,
                &screen.qualifiers,
            )
            || claim_follows(
                rest,
                &screen.heat_subjects,
                &screen.heat_effect_verbs,
                &screen.heat_verb_links,
            )
        {
            return true;
        }
        rest = tail.trim_start_matches(is_gap);
    }
    false
}

/// Runtime non-diagnostic & safety filter shared by deterministic and LLM Sleep Briefs.
pub fn is_safe_brief(brief: &SleepBrief) -> bool {
    let required = [
        brief.headline.as_str(),
        brief.pattern_summary.as_str(),
        brief.physiology_insight.as_str(),
        brief.patch_value.as_str(),
        brief.tonight_experiment.as_str(),
        brief.advisor_question.as_str(),
        brief.curve_profile.as_str(),
        brief.result_source.as_str(),
        brief.model_id.as_str(),
    ];
    if required.iter().any(|f| f.trim().is_empty()) {
        return false;
    }
    if !is_valid_curve_profile(&brief.curve_profile) {
        return false;
    }
    let combined = format!(
        "{} {} {} {} {} {}",
        brief.headline,
        brief.pattern_summary,
        brief.physiology_insight,
        brief.patch_value,
        brief.tonight_experiment,
        brief.advisor_question
    );
    !contains_forbidden_claim(&combined)
}

/// Deterministic thermoregulation-grounded Sleep Brief used as instant fallback
/// if the LLM times out or no ANTHROPIC_API_KEY is configured.
pub fn deterministic_sleep_brief(answers: &BTreeMap<usize, usize>) -> SleepBrief {
    let q1 = *answers.get(&0).unwrap_or(&0);
    let q2 = *answers.get(&1).unwrap_or(&0);
    let q3 = *answers.get(&2).unwrap_or(&0);
    let q5 = *answers.get(&4).unwrap_or(&3);

    let (headline, curve_profile, physiology, tonight, advisor) = match q1 {
        0 => (
            "Your answers suggest warm nights",
            "heat_spike",
            if q2 == 3 {
                "Body temperature usually dips overnight, and sweats have many possible reasons. If they persist, talk to a clinician."
            } else {
                "Body temperature usually dips overnight. Warm bedding can slow that dip."
            },
            "Drop bedroom temp 2°F before bed and note when you kick covers off.",
            "Does my temperature change around the times I feel hot?",
        ),
        1 => (
            "Your answers point to night wake-ups",
            "rem_3am",
            "Body temperature usually reaches its low a few hours before morning, when sleep is often lighter.",
            "Keep a light sheet nearby tonight and check if the bed feels warm.",
            "Do temperature changes line up with my wake-ups?",
        ),
        2 => (
            "Your answers point to slow sleep onset",
            "delayed_onset",
            "Body temperature usually starts to drop before sleep. Warm hands and feet help release heat.",
            if q2 == 1 {
                "Warm your feet 10 minutes before bed while keeping your bedroom cool."
            } else {
                "Fold your duvet back 20 minutes before bed so it can cool."
            },
            "How fast does my temperature drop in my first hour in bed?",
        ),
        _ => (
            "Your answers point to tired mornings",
            "flat_recovery",
            "Temperature is one of many things that can shape a night. If fatigue persists, talk to a clinician.",
            "Rate morning and 2 PM energy tomorrow alongside how warm your bed felt.",
            "How much does my temperature change across the night?",
        ),
    };

    let core_pattern = match (q1, q2) {
        (0, 0) => "feeling warm early in the night",
        (0, 1) => "feeling warm mid-night",
        (0, 2) => "feeling warm before waking",
        (0, 3) => "sudden night sweats",
        (0, _) => "feeling warm overnight",
        (1, 0) => "wake-ups in a bed that feels warm",
        (1, 1) => "wake-ups with a racing mind",
        (1, 2) => "wake-ups when a partner moves or feels warm",
        (1, 3) => "unexplained night wake-ups",
        (1, _) => "night wake-ups",
        (2, 0) => "slow onset in a warm bed",
        (2, 1) => "slow onset with cold feet",
        (2, 2) => "slow onset with an active mind",
        (2, 3) => "inconsistent sleep onset",
        (2, _) => "slow sleep onset",
        (_, 0) => "first-hour morning fatigue",
        (_, 1) => "late-morning fatigue",
        (_, 2) => "mid-afternoon fatigue",
        (_, 3) => "all-day fatigue",
        _ => "unrefreshed mornings",
    };

    let context_tail = match (q5, q3) {
        (0, 1) => " despite cooling sheets, plus clashing temps",
        (0, 2) => " despite cooling sheets, with a partner affected",
        (0, _) => " despite cooling sheets, fans, or AC",
        (1, 1) => " despite a sleep tracker, plus clashing temps",
        (1, 2) => " despite a sleep tracker, with a partner affected",
        (1, _) => " despite using a sleep tracker",
        (2, 1) => " despite mattress upgrades, plus clashing temps",
        (2, 2) => " despite mattress upgrades, with a partner affected",
        (2, _) => " despite mattress or topper changes",
        (_, 1) => ", plus clashing bed temps",
        (_, 2) => ", with a partner affected",
        _ => ", before trying any fixes",
    };

    let patch_value = "One night with a sensor patch, a report lining temperature changes up with wake-ups, and an advisor call.";

    SleepBrief {
        headline: headline.to_string(),
        pattern_summary: format!("Non-diagnostic: {core_pattern}{context_tail}."),
        physiology_insight: physiology.to_string(),
        patch_value: patch_value.to_string(),
        tonight_experiment: tonight.to_string(),
        advisor_question: advisor.to_string(),
        curve_profile: curve_profile.to_string(),
        result_source: "rules_fallback".to_string(),
        model_id: "deterministic-v1".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttributionInput {
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub utm_content: Option<String>,
    pub ad_id: Option<String>,
    pub referrer: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartVisitRequest {
    pub visitor_id: Option<String>,
    pub attribution: Option<AttributionInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerRequest {
    pub attempt_id: String,
    pub step_index: usize,
    pub answer_index: usize,
    pub latency_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaimOfferRequest {
    pub attempt_id: String,
    pub email: String,
    pub reminder_opt_in: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckoutRequest {
    pub attempt_id: String,
    pub code: String,
    pub test_card_last4: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfferSummary {
    pub offer_id: String,
    pub code: String,
    pub list_price_cents: i64,
    pub discount_cents: i64,
    pub final_price_cents: i64,
    pub arm: String,
    pub policy_version: String,
    pub propensity_score: f64,
    pub is_retake_return: bool,
    pub redeemed: bool,
    pub email_status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigResponse {
    pub quiz_version: String,
    pub list_price_cents: i64,
    pub discount_tiers_cents: Vec<i64>,
    pub email_live: bool,
    pub ai_live: bool,
    pub checkout_mode: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn assert_safe_brief(brief: &SleepBrief, context: &str) {
        assert!(
            is_safe_brief(brief),
            "{context}: SleepBrief failed runtime safety check: {brief:?}"
        );
        assert_eq!(brief.result_source, "rules_fallback", "{context}");
        assert!(
            brief
                .pattern_summary
                .to_ascii_lowercase()
                .contains("non-diagnostic"),
            "{context}: pattern_summary must state non-diagnostic scope"
        );
    }

    #[test]
    fn is_safe_brief_rejects_diagnostic_and_regulatory_claims() {
        let mut answers = BTreeMap::new();
        answers.insert(0, 0);
        answers.insert(1, 3);
        let base = deterministic_sleep_brief(&answers);
        assert!(is_safe_brief(&base));
        assert!(
            base.physiology_insight.contains("clinician"),
            "sudden night-sweats branch should include calm clinician-sharing note"
        );
        for bad_phrase in [
            "You have sleep apnea.",
            "HIPAA compliant",
            "FDA-cleared device",
            "medical-grade patch",
        ] {
            let mut bad = base.clone();
            bad.physiology_insight = bad_phrase.to_string();
            assert!(
                !is_safe_brief(&bad),
                "is_safe_brief must reject '{bad_phrase}'"
            );
        }
    }

    #[test]
    fn is_safe_brief_ascii_case_folding_and_field_invariants() {
        for phrase in FORBIDDEN_MEDICAL_PHRASES
            .into_iter()
            .chain(FORBIDDEN_OVERCLAIMS)
        {
            assert!(
                phrase.is_ascii(),
                "forbidden phrase '{phrase}' must be ASCII"
            );
            assert_eq!(
                phrase.to_ascii_lowercase(),
                phrase,
                "forbidden phrase '{phrase}' must be lowercase"
            );
        }

        let mut answers = BTreeMap::new();
        answers.insert(0, 0);
        answers.insert(1, 0);
        let base = deterministic_sleep_brief(&answers);
        assert!(is_safe_brief(&base));

        // Every forbidden phrase is rejected in uppercase and mixed-case alongside Unicode text.
        for phrase in FORBIDDEN_MEDICAL_PHRASES
            .into_iter()
            .chain(FORBIDDEN_OVERCLAIMS)
        {
            let upper = phrase.to_ascii_uppercase();
            let mut mixed = String::with_capacity(phrase.len());
            let mut upper_next = true;
            for b in phrase.bytes() {
                if upper_next {
                    mixed.push(char::from(b.to_ascii_uppercase()));
                } else {
                    mixed.push(char::from(b));
                }
                upper_next = !upper_next;
            }

            let mut bad_headline = base.clone();
            bad_headline.headline = format!("87–95°F summary — {upper}");
            assert!(
                !is_safe_brief(&bad_headline),
                "headline must reject uppercase '{upper}'"
            );

            let mut bad_advisor = base.clone();
            bad_advisor.advisor_question = format!("Could {mixed} explain ~1°C drift?");
            assert!(
                !is_safe_brief(&bad_advisor),
                "advisor_question must reject mixed-case '{mixed}'"
            );
        }

        // Reject forbidden phrases across all 6 user-facing brief fields.
        let mut field_cases = [
            base.clone(),
            base.clone(),
            base.clone(),
            base.clone(),
            base.clone(),
            base.clone(),
        ];
        field_cases[0].headline = "DIAGNOSIS: thermal disruption".to_string();
        field_cases[1].pattern_summary = "We Diagnose your sleep pattern".to_string();
        field_cases[2].physiology_insight = "This can CURE YOUR sleep issues".to_string();
        field_cases[3].patch_value = "An FDA APPROVED overnight sensor".to_string();
        field_cases[4].tonight_experiment = "Follow this Medical Advice tonight".to_string();
        field_cases[5].advisor_question = "Can you PRESCRIBE a sleep aid?".to_string();
        for (i, case) in field_cases.iter().enumerate() {
            assert!(
                !is_safe_brief(case),
                "is_safe_brief must reject forbidden phrase in field #{i}"
            );
        }

        // Empty/whitespace-only required fields and invalid curve profiles must fail closed.
        let mut empty_field = base.clone();
        empty_field.tonight_experiment = "   ".to_string();
        assert!(!is_safe_brief(&empty_field));

        let mut bad_curve = base;
        bad_curve.curve_profile = "unknown_curve".to_string();
        assert!(!is_safe_brief(&bad_curve));
    }

    fn brief_with_insight(text: &str) -> SleepBrief {
        let mut brief = deterministic_sleep_brief(&BTreeMap::new());
        brief.physiology_insight = text.to_string();
        brief
    }

    #[test]
    fn is_safe_brief_rejects_every_phrase_under_separator_and_case_variants() {
        let separators = [
            "  ", "\n", "\t", "\r\n", "-", " - ", "\u{00ad}", "\u{00a0}", "\u{1680}", "\u{2007}",
            "\u{2009}", "\u{200b}", "\u{200c}", "\u{200d}", "\u{2010}", "\u{2011}", "\u{2012}",
            "\u{2013}", "\u{2014}", "\u{2015}", "\u{202f}", "\u{2060}", "\u{2212}", "\u{3000}",
            "\u{feff}", "\u{fe63}", "\u{ff0d}", ", ", "... ", ": ", "/", "_", " **", "",
        ];
        for phrase in FORBIDDEN_MEDICAL_PHRASES
            .into_iter()
            .chain(FORBIDDEN_OVERCLAIMS)
        {
            let words: Vec<&str> = phrase.split([' ', '-']).collect();
            for sep in separators {
                let joined = words.join(sep);
                let fullwidth: String = joined
                    .chars()
                    .map(|c| match c {
                        '!'..='~' => char::from_u32(u32::from(c) + 0xfee0).unwrap(),
                        _ => c,
                    })
                    .collect();
                for variant in [joined.clone(), joined.to_uppercase(), fullwidth] {
                    for text in [variant.clone(), format!("Note:{variant}. Sleep cool.")] {
                        assert!(
                            !is_safe_brief(&brief_with_insight(&text)),
                            "must reject {text:?}"
                        );
                    }
                }
            }
            let spelled: String = phrase.chars().flat_map(|c| [c, '.']).collect();
            assert!(
                !is_safe_brief(&brief_with_insight(&spelled)),
                "must reject {spelled:?}"
            );
        }
    }

    #[test]
    fn is_safe_brief_rejects_diagnosis_treatment_regulatory_and_medication_claims() {
        for text in [
            "You have  insomnia",
            "You have\nsleep apnea",
            "FDA-approved",
            "This is a F.D.A. approved patch.",
            "Warm nights.You have insomnia.",
            "You have in\u{200b}somnia.",
            "You've got insomnia.",
            "You\u{2019}ve got chronic insomnia.",
            "You have obstructive sleep apnoea.",
            "You likely have a sleep disorder.",
            "You may have undiagnosed sleep apnea.",
            "You have sleep-onset insomnia.",
            "You show signs of narcolepsy.",
            "Bed heat is feeding your insomnia.",
            "Diagnosis \u{2014} insomnia",
            "Diagnosis : overheating",
            "This pattern is consistent with sleep apnea.",
            "Night sweats like these suggest perimenopause.",
            "The patch detects sleep apnea overnight.",
            "Cooling treats insomnia.",
            "A cooler bed cures your insomnia.",
            "A cooler bed will cure poor sleep.",
            "Our clinically proven patch.",
            "Approved by the FDA.",
            "Take melatonin tonight.",
            "Take 3mg of melatonin at 9 PM.",
            "Take 0.5 mg melatonin before bed.",
            "Try a sleep aid tonight.",
            "Stop taking your medication tonight.",
            "Ask about Ambien.",
        ] {
            assert!(
                !is_safe_brief(&brief_with_insight(text)),
                "must reject {text:?}"
            );
        }
    }

    #[test]
    fn is_safe_brief_rejects_heat_as_cause_and_invented_or_promised_extras() {
        for text in [
            "Bed heat wakes you around 3 AM",
            "Heat is the cause.",
            "A heat spike wakes you.",
            "Trapped mattress heat breaks deep sleep",
            "Warmth is likely disrupting your sleep.",
            "Slight bed warmth snaps you awake.",
            "Your wake-ups are due to heat.",
            "This pattern is driven by bed heat.",
            "These are signs of sleep apnea.",
            "Fatigue caused by insomnia.",
            "Bring this to your 30-minute advisor call.",
            "The underarm patch logs a minute-by-minute graph.",
            "The sensor patch shows heat is the cause.",
            "The report shows warmth wakes you.",
            "The patch diagnoses sleep apnea.",
            "The report rules out insomnia.",
            "Your patch will ship tomorrow.",
            "The report will be sent to you.",
            "Orion will explain your night.",
            "The Orion patch tracks temperature.",
        ] {
            assert!(
                !is_safe_brief(&brief_with_insight(text)),
                "must reject {text:?}"
            );
        }
    }

    #[test]
    fn is_safe_brief_accepts_honest_non_diagnostic_copy() {
        for text in [
            "This is not a medical diagnosis. Share your graph with a doctor if needed.",
            "Not a diagnosis; a pattern worth sharing with a clinician.",
            "This is not a diagnosis of a sleep disorder.",
            "Orient does not diagnose or treat any condition.",
            "Orient does not diagnose or treat insomnia.",
            "Orient is not a cure and not a medical device.",
            "We do not diagnose; we log temperature overnight.",
            "Non-diagnostic pattern shows mid-night overheating.",
            "If night sweats keep happening, share your pattern with a clinician.",
            "Take ambient readings for a week.",
            "Ambient warmth can delay sleep.",
            "Evening cooling and melatonin release arrive together.",
            "Hold a 65\u{2013}68\u{b0}F day and night range.",
            "Secure your lighter sheet within reach.",
            "Treat yourself to a cooler room tonight.",
            "You have restless nights when the bed runs warm.",
            "You have a warm bed and a racing mind.",
            "Your sleep onset slows when your hands and feet stay cold.",
            "This suggests a sleep pattern with warm hours.",
            "A recording would show where changes line up with wake-ups.",
            "Heat and wake-ups can line up by chance.",
            "A one-night wearable sensor patch tracks body-temperature patterns.",
            "The report lines temperature changes up with wake-ups.",
            "An advisor call goes through the report with you.",
            "Bring this question to your sleep advisor.",
            "Try a lighter sheet and start your fan an hour before bed.",
            "Consider a cooler bedroom and reduce your bedding.",
            "Your core temperature dips \u{2248}1\u{b0}C: that drop starts sleep.",
        ] {
            assert!(
                is_safe_brief(&brief_with_insight(text)),
                "must accept {text:?}"
            );
        }
        for step in 0..TOTAL_QUIZ_STEPS {
            for q1 in 0..4 {
                let Some(q) = question_for_step(step, Some(q1)) else {
                    panic!("missing question for step {step}");
                };
                for option in &q.options {
                    let text = format!("{} {}. {}", q.title, option.label, option.short_tag);
                    assert!(is_safe_brief(&brief_with_insight(&text)), "{text:?}");
                }
            }
        }
    }

    #[test]
    fn exhaustive_all_4096_paths_per_q2_branch_produce_safe_briefs() {
        // Sweep ALL 4 adaptive Q2 branches x 4^6 = 16,384 complete 7-step quiz paths.
        let mut checked = 0_usize;
        for q1 in 0..4 {
            for code in 0..4096_usize {
                let mut answers = BTreeMap::new();
                answers.insert(0, q1);
                let mut rem = code;
                for step in 1..TOTAL_QUIZ_STEPS {
                    answers.insert(step, rem % 4);
                    rem /= 4;
                }
                let brief = deterministic_sleep_brief(&answers);
                assert_safe_brief(&brief, &format!("q1={q1},code={code}"));
                checked += 1;
            }
        }
        assert_eq!(checked, 4 * 4096);
    }

    #[test]
    fn deterministic_fuzz_partial_and_out_of_range_answers_never_panic() {
        let mut state: u64 = 0xD00D_CAFE_BABE_2026;
        let mut next_u64 = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };

        for iter in 0..4096_usize {
            let mut answers = BTreeMap::new();
            for step in 0..10_usize {
                let r = next_u64();
                if r % 3 != 0 {
                    let ans = match r % 7 {
                        0 => 999,
                        1 => usize::MAX,
                        _ => (r as usize) % 6,
                    };
                    answers.insert(step, ans);
                }
            }
            let brief = deterministic_sleep_brief(&answers);
            assert_safe_brief(&brief, &format!("fuzz_iter={iter}"));
            let q1_opt = answers.get(&0).copied();
            let _ = branch_key_for_q1(q1_opt.unwrap_or(usize::MAX));
            let _ = question_for_step(iter % 12, q1_opt);
        }
    }

    #[test]
    fn pricing_floor_and_oneshot_protection_hold_for_all_tiers() {
        for &discount in &DISCOUNT_TIERS_CENTS {
            let final_price_cents = TEST_PRICE_CENTS - discount;
            let net_margin_cents = final_price_cents - ESTIMATED_COGS_CENTS;
            assert!(
                final_price_cents >= MIN_FINAL_PRICE_CENTS,
                "discount {discount} breaks final price floor: {final_price_cents}"
            );
            assert!(
                net_margin_cents >= MIN_NET_MARGIN_CENTS,
                "discount {discount} breaks net margin floor: {net_margin_cents}"
            );
            assert!(is_valid_discount_tier(discount));
        }

        // Underwater / negative discounts must always be rejected.
        for bad in [-500, -1, 1001, 1100, 1400, 2000, 2500, 3000, i64::MAX] {
            assert!(
                !is_valid_discount_tier(bad),
                "bad discount {bad} must fail oneshot protection"
            );
        }
        assert!(is_valid_discount_tier(0));
        assert!(is_valid_discount_tier(1000));
    }

    #[test]
    fn quiz_schema_structural_invariants_hold() {
        let schema = quiz_schema();
        assert_eq!(schema.quiz_version, QUIZ_VERSION);
        assert_eq!(schema.total_steps, TOTAL_QUIZ_STEPS);
        assert_eq!(schema.q2_branches.len(), 4);
        assert_eq!(schema.shared_questions.len(), TOTAL_QUIZ_STEPS - 2);

        let mut seen_keys = BTreeSet::new();
        let mut check_q = |q: &QuizQuestion| {
            assert!(!q.eyebrow.trim().is_empty());
            assert!(!q.title.trim().is_empty());
            assert!(seen_keys.insert(q.key.clone()), "duplicate key {}", q.key);
            assert_eq!(q.options.len(), 4, "question {} must have 4 options", q.key);
            for (i, o) in q.options.iter().enumerate() {
                assert_eq!(o.index, i);
                assert!(!o.label.trim().is_empty());
                assert!(!o.short_tag.trim().is_empty());
            }
        };

        check_q(&schema.q1);
        for b in all_branch_keys() {
            let q2 = schema.q2_branches.get(b).expect("missing Q2 branch");
            assert_eq!(q2.step_index, 1);
            assert_eq!(q2.branch_key, b);
            check_q(q2);
        }
        for q in &schema.shared_questions {
            check_q(q);
        }
        assert_eq!(seen_keys.len(), 10);
    }

    #[test]
    fn attempt_state_fsm_rejects_illegal_transitions() {
        for state in AttemptState::ALL {
            for event in AttemptEvent::ALL {
                let expected_ok = matches!(
                    (state, event),
                    (AttemptState::Started, AttemptEvent::AnswerRecorded { .. })
                        | (
                            AttemptState::InProgress,
                            AttemptEvent::AnswerRecorded { .. }
                        )
                        | (AttemptState::Abandoned, AttemptEvent::AnswerRecorded { .. })
                        | (
                            AttemptState::Completed,
                            AttemptEvent::AnswerRecorded { completed: true }
                        )
                        | (AttemptState::Started, AttemptEvent::IdleTimedOut)
                        | (AttemptState::InProgress, AttemptEvent::IdleTimedOut)
                        | (AttemptState::Completed, AttemptEvent::BriefGenerated)
                        | (AttemptState::ResultGenerated, AttemptEvent::BriefGenerated)
                        | (AttemptState::Completed, AttemptEvent::OfferClaimed)
                        | (AttemptState::ResultGenerated, AttemptEvent::OfferClaimed)
                        | (AttemptState::OfferClaimed, AttemptEvent::OfferClaimed)
                        | (AttemptState::OfferClaimed, AttemptEvent::BriefGenerated)
                );
                let res = state.transition(event);
                assert_eq!(
                    res.is_ok(),
                    expected_ok,
                    "AttemptState::{state:?} + {event:?} => {res:?}"
                );
            }
        }
        assert!(AttemptState::OfferClaimed.is_terminal());
        assert!(AttemptState::Started
            .transition(AttemptEvent::OfferClaimed)
            .is_err());
        assert!(AttemptState::Abandoned
            .transition(AttemptEvent::OfferClaimed)
            .is_err());
        assert!(AttemptState::OfferClaimed
            .transition(AttemptEvent::IdleTimedOut)
            .is_err());
    }

    #[test]
    fn offer_state_fsm_enforces_single_use_and_decline_safety() {
        for state in OfferState::ALL {
            for event in OfferEvent::ALL {
                let res = state.transition(event);
                if state.is_terminal() {
                    assert!(
                        res.is_err(),
                        "terminal OfferState::{state:?} must reject {event:?}"
                    );
                } else {
                    assert!(
                        res.is_ok(),
                        "active OfferState::{state:?} must accept {event:?}"
                    );
                }
            }
        }
        // Declining a test card preserves redeemability until an approved payment redeems atomically.
        let s = OfferState::Active
            .transition(OfferEvent::ApplyCode)
            .unwrap()
            .transition(OfferEvent::PaymentDeclined)
            .unwrap();
        assert_eq!(s, OfferState::PaymentDeclined);
        assert!(s.can_redeem());
        let redeemed = s.transition(OfferEvent::Redeem).unwrap();
        assert_eq!(redeemed, OfferState::Redeemed);
        assert!(!redeemed.can_redeem());
        assert!(redeemed.transition(OfferEvent::ApplyCode).is_err());
        assert!(redeemed.transition(OfferEvent::PaymentDeclined).is_err());
        assert!(redeemed.transition(OfferEvent::Redeem).is_err());
        assert!(redeemed.transition(OfferEvent::Expire).is_err());
    }

    #[test]
    fn email_job_state_fsm_blocks_unsubscribed_and_suppressed_reminders() {
        for state in EmailJobState::ALL {
            for event in EmailJobEvent::ALL {
                let res = state.transition(event);
                if state.is_terminal() {
                    assert!(
                        res.is_err(),
                        "terminal EmailJobState::{state:?} must reject {event:?}"
                    );
                }
                if event == EmailJobEvent::SendReminder {
                    assert_eq!(
                        res.is_ok(),
                        state.can_send_reminder(),
                        "SendReminder mismatch on {state:?}"
                    );
                }
            }
        }
        // Explicit illegal transitions: Unsubscribed -> Reminded, Suppressed -> Queued, Reminded -> Reminded.
        assert!(EmailJobState::Unsubscribed
            .transition(EmailJobEvent::SendReminder)
            .is_err());
        assert!(EmailJobState::Suppressed
            .transition(EmailJobEvent::Retry)
            .is_err());
        assert!(EmailJobState::Suppressed
            .transition(EmailJobEvent::SendReminder)
            .is_err());
        let reminded = EmailJobState::Queued
            .transition(EmailJobEvent::SendSucceeded)
            .unwrap()
            .transition(EmailJobEvent::Deliver)
            .unwrap()
            .transition(EmailJobEvent::Open)
            .unwrap()
            .transition(EmailJobEvent::SendReminder)
            .unwrap();
        assert_eq!(reminded, EmailJobState::Reminded);
        assert!(reminded.transition(EmailJobEvent::SendReminder).is_err());
        assert_eq!(
            reminded.transition(EmailJobEvent::Unsubscribe).unwrap(),
            EmailJobState::Unsubscribed
        );
    }
}
