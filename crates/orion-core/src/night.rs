//! The one inferred night profile. Headline, score label, heat map, peak window and the
//! transition curve all read this table, so they cannot disagree. It is an inference from
//! quiz answers, never a measurement.

use serde::Serialize;

pub const NIGHT_SLOTS: usize = 16;
const NIGHT_START_MIN: usize = 22 * 60;
const SLOT_MIN: usize = 30;

/// How strongly the answers point to warmth.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HeatRole {
    Likely,
    Possible,
    Unlikely,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StageKind {
    Onset,
    Deep,
    Rem,
    Light,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Stage {
    pub label: &'static str,
    pub kind: StageKind,
    pub start: usize,
    pub span: usize,
}

/// Half-hour slots, `end` exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct HeatWindow {
    pub start: usize,
    pub end: usize,
    pub peak: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HeatSlot {
    /// Clock label on the map's example night, not the visitor's own times.
    pub time: String,
    /// 0 low, 1 slight, 2 some, 3 high, 4 peak.
    pub level: u8,
    pub note: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Driver {
    pub label: &'static str,
    /// Same scale as `HeatSlot::level`.
    pub level: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NightProfile {
    pub heat: HeatRole,
    pub match_label: &'static str,
    pub match_sub: &'static str,
    /// Thermal match percent, indexed by the Q3 answer, then the Q4 answer.
    pub match_pct: [[u8; 4]; 4],
    pub window: Option<HeatWindow>,
    pub window_label: &'static str,
    pub window_sub: &'static str,
    pub callout: &'static str,
    pub measure: &'static str,
    pub stages: &'static [Stage],
    pub slots: Vec<HeatSlot>,
    pub drivers: [Driver; 3],
}

const fn stage(label: &'static str, kind: StageKind, start: usize, span: usize) -> Stage {
    Stage {
        label,
        kind,
        start,
        span,
    }
}

const TYPICAL_STAGES: [Stage; 7] = [
    stage("Onset", StageKind::Onset, 0, 2),
    stage("Deep", StageKind::Deep, 2, 3),
    stage("REM", StageKind::Rem, 5, 1),
    stage("Deep", StageKind::Deep, 6, 3),
    stage("REM", StageKind::Rem, 9, 3),
    stage("Light", StageKind::Light, 12, 2),
    stage("REM", StageKind::Rem, 14, 2),
];

const SLOW_ONSET_STAGES: [Stage; 7] = [
    stage("Onset", StageKind::Onset, 0, 3),
    stage("Deep", StageKind::Deep, 3, 3),
    stage("REM", StageKind::Rem, 6, 1),
    stage("Deep", StageKind::Deep, 7, 3),
    stage("REM", StageKind::Rem, 10, 2),
    stage("Light", StageKind::Light, 12, 2),
    stage("REM", StageKind::Rem, 14, 2),
];

fn window(start: usize, end: usize, peak: usize) -> Option<HeatWindow> {
    Some(HeatWindow { start, end, peak })
}

fn clock(slot: usize) -> (String, &'static str) {
    let min = (NIGHT_START_MIN + slot * SLOT_MIN) % (24 * 60);
    let hour = match (min / 60) % 12 {
        0 => 12,
        h => h,
    };
    let half = if min >= 12 * 60 { "PM" } else { "AM" };
    (format!("{hour}:{:02}", min % 60), half)
}

fn clock_range(start: usize, end: usize) -> String {
    let (from, from_half) = clock(start);
    let (to, to_half) = clock(end);
    if from_half == to_half {
        format!("{from} – {to} {to_half}")
    } else {
        format!("{from} {from_half} – {to} {to_half}")
    }
}

/// Q2 option 3 stands in for anything out of range, matching the schema's last option.
fn clamp_pair(q1: usize, q2: usize) -> (usize, usize) {
    (q1.min(3), q2.min(3))
}

fn slot_level(heat: HeatRole, window: Option<HeatWindow>, slot: usize, floor: u8) -> u8 {
    let Some(w) = window else { return 0 };
    let outside = if slot < w.start {
        w.start - slot
    } else {
        (slot + 1).saturating_sub(w.end)
    };
    let level = match (heat, outside) {
        (HeatRole::Likely, 0) if slot == w.peak => 4,
        (HeatRole::Likely, 0) => 3,
        (HeatRole::Likely, 1) | (HeatRole::Possible, 0) => 2,
        (HeatRole::Likely, 2) | (HeatRole::Possible, 1) => 1,
        _ => 0,
    };
    level.max(floor)
}

fn slot_note(q1: usize, q2: usize, heat: HeatRole, kind: StageKind, level: u8) -> &'static str {
    if heat == HeatRole::Unlikely {
        return "Few clues point to warmth here.";
    }
    let in_window = level >= if heat == HeatRole::Likely { 3 } else { 2 };
    if in_window {
        return match (q1, q2) {
            (0, 0..=2) => "You said you feel warm around here.",
            (0, _) => "Sudden warmth can come at any point.",
            (1, 2) => "A shared bed can feel warmer here.",
            (2, 0) => "Warm bedding can slow the usual cool-down before sleep.",
            (2, 1) => "Cold feet can slow heat release before sleep.",
            (2, _) => "The usual cool-down before sleep may be slower.",
            _ if heat == HeatRole::Likely => "Likely warm here, from your answers.",
            _ => "Could be warm here, from your answers.",
        };
    }
    match (level, kind) {
        (0, StageKind::Onset) => "Body temperature usually starts to drop here.",
        (0, _) => "Likely cool here, from your answers.",
        _ => "Some warmth is possible around here.",
    }
}

/// The profile for one Q1 x Q2 pair. These two answers alone decide the cause and the timing.
pub fn night_profile(q1: usize, q2: usize) -> NightProfile {
    let (q1, q2) = clamp_pair(q1, q2);
    use HeatRole::{Likely, Possible, Unlikely};

    // Base match percent, heat window, and driver levels [warmth in bed, warmth in REM, slower cool-down].
    let (heat, base, window, drivers) = match (q1, q2) {
        (0, 0) => (Likely, 82, window(0, 4, 2), [3, 0, 3]),
        (0, 1) => (Likely, 84, window(6, 10, 7), [3, 1, 0]),
        (0, 2) => (Likely, 82, window(14, 16, 14), [3, 2, 0]),
        (0, _) => (Likely, 80, window(9, 12, 10), [3, 2, 0]),
        (1, 0) => (Likely, 80, window(9, 12, 10), [3, 3, 0]),
        (1, 1) => (Unlikely, 34, None, [0, 0, 0]),
        (1, 2) => (Possible, 64, window(9, 12, 10), [2, 2, 0]),
        (1, _) => (Possible, 58, window(9, 12, 10), [1, 2, 0]),
        (2, 0) => (Likely, 80, window(0, 3, 1), [3, 0, 3]),
        (2, 1) => (Possible, 62, window(0, 3, 1), [1, 0, 2]),
        (2, 2) => (Unlikely, 32, None, [0, 0, 0]),
        (2, _) => (Possible, 58, window(0, 3, 1), [1, 0, 2]),
        _ => (Possible, 58, window(9, 12, 10), [1, 2, 0]),
    };

    // A shared bed and more frequent nights nudge the score, but never across a label.
    const PARTNER: [i32; 4] = [0, 4, 2, 1];
    const FREQUENCY: [i32; 4] = [-4, -2, 0, 4];
    let match_pct = PARTNER.map(|p| FREQUENCY.map(|f| (base + p + f) as u8));

    let (match_label, match_sub, callout) = match heat {
        Likely => ("High", "Strong warmth clues", "Warmer"),
        Possible => ("Moderate", "Some warmth clues", "Maybe warmer"),
        Unlikely => ("Low", "Few warmth clues", ""),
    };
    // Words, not clock times: the quiz never asks when the visitor goes to bed or wakes.
    let (window_label, window_sub, measure) = match (q1, q2) {
        _ if heat == Unlikely => ("None", "Few clues point to warmth", "Overnight Curve"),
        (0, 0) => (
            "First 2 hours",
            "When you said you feel warm",
            "Early-Night Warmth",
        ),
        (0, 1) => (
            "Middle of the night",
            "When you said you feel warm",
            "Mid-Night Warmth",
        ),
        (0, 2) => (
            "Last hour",
            "When you said you feel warm",
            "Late-Night Warmth",
        ),
        (0, _) => (
            "Later in the night",
            "Typical. Sweats can come any time",
            "Warm Spells",
        ),
        (2, _) => (
            "Falling asleep",
            "While your body cools down",
            "Bedtime Cool-Down",
        ),
        _ => (
            "Later in the night",
            "Typical. REM runs longer then",
            "Warmth in REM",
        ),
    };

    let stages: &'static [Stage] = if q1 == 2 {
        &SLOW_ONSET_STAGES
    } else {
        &TYPICAL_STAGES
    };
    let floor = u8::from((q1, q2) == (0, 3));
    let slots = stages
        .iter()
        .flat_map(|s| (s.start..s.start + s.span).map(|slot| (slot, s.kind)))
        .map(|(slot, kind)| {
            let level = slot_level(heat, window, slot, floor);
            HeatSlot {
                time: clock_range(slot, slot + 1),
                level,
                note: slot_note(q1, q2, heat, kind, level),
            }
        })
        .collect();

    NightProfile {
        heat,
        match_label,
        match_sub,
        match_pct,
        window,
        window_label,
        window_sub,
        callout,
        measure,
        stages,
        slots,
        drivers: [
            Driver {
                label: "Warmth in Bed",
                level: drivers[0],
            },
            Driver {
                label: "Warmth in REM",
                level: drivers[1],
            },
            Driver {
                label: "Slower Cool-Down",
                level: drivers[2],
            },
        ],
    }
}

/// Every profile, indexed by the Q1 answer, then the Q2 answer.
pub fn all_night_profiles() -> Vec<Vec<NightProfile>> {
    (0..4)
        .map(|q1| (0..4).map(|q2| night_profile(q1, q2)).collect())
        .collect()
}

pub(crate) struct NightCopy {
    pub headline: &'static str,
    pub pattern: &'static str,
    pub why: &'static str,
    pub tonight: &'static str,
    pub ask: &'static str,
}

/// Brief wording for the same Q1 x Q2 pair, kept next to the profile it must agree with.
pub(crate) fn night_copy(q1: usize, q2: usize) -> NightCopy {
    let (headline, pattern, why, tonight, ask) = match clamp_pair(q1, q2) {
        (0, 0) => (
            "Your answers suggest warm early nights",
            "You feel too warm in the first two hours of the night.",
            "Body temperature usually drops as sleep starts. Warm bedding can slow that drop.",
            "Fold the duvet back 20 minutes before bed so it can cool.",
            "Does my temperature stay high in the first two hours?",
        ),
        (0, 1) => (
            "Your answers suggest warm nights",
            "You feel too warm in the middle of the night.",
            "Body temperature usually dips overnight. Warm bedding can slow that dip.",
            "Use a lighter cover tonight and note when you kick it off.",
            "Does my temperature climb in the middle of the night?",
        ),
        (0, 2) => (
            "Your answers suggest warmth before waking",
            "You feel too warm in the last hour of the night.",
            "Body temperature usually starts to rise before morning. Warm bedding can add to that.",
            "Keep a light sheet in reach and swap to it if you feel warm.",
            "When does my temperature start to rise?",
        ),
        (0, _) => (
            "Your answers point to sudden sweats",
            "You get sudden hot flashes or night sweats.",
            "Body temperature usually dips overnight, and sweats have many possible reasons. If they persist, talk to a clinician.",
            "Keep a light layer in reach and note each sweat.",
            "What does my temperature do around each sweat?",
        ),
        (1, 0) => (
            "Your answers suggest warm wake-ups",
            "You wake at night and the bed feels warm.",
            "Body temperature usually reaches its low a few hours before morning, when sleep is often lighter.",
            "Keep a light sheet nearby and swap to it if the bed feels warm.",
            "Do temperature changes line up with my wake-ups?",
        ),
        (1, 1) => (
            "Your answers point to a racing mind",
            "You wake at night with a racing mind. Few clues point to warmth.",
            "Brief wake-ups are normal. An alert mind can make it harder to drift off again.",
            "Keep a notepad by the bed and write the thought down.",
            "Does my temperature stay steady through the night?",
        ),
        (1, 2) => (
            "Your answers point to a shared bed",
            "You wake when your partner moves or feels warm.",
            "Movement can interrupt light sleep, and a shared bed can feel warmer.",
            "Try separate covers tonight and see if you wake less.",
            "Do temperature changes line up with my wake-ups?",
        ),
        (1, _) => (
            "Your wake-ups have no clear pattern yet",
            "You wake at night and nothing stands out.",
            "Brief wake-ups are normal, and many things can add to them.",
            "Each time you wake, note whether you feel warm.",
            "Do temperature changes line up with my wake-ups?",
        ),
        (2, 0) => (
            "Your answers suggest a warm bedtime",
            "You take a long time to fall asleep in a warm bed.",
            "Body temperature usually starts to drop before sleep. Warm bedding can slow that drop.",
            "Fold the duvet back 20 minutes before bed so it can cool.",
            "How fast does my temperature drop in my first hour in bed?",
        ),
        (2, 1) => (
            "Your answers point to slow cooling",
            "Cold feet or heavy blankets bother you at bedtime.",
            "Body temperature usually starts to drop before sleep. Warm hands and feet help release heat.",
            "Warm your feet for 10 minutes before bed in a cool room.",
            "How fast does my temperature drop in my first hour in bed?",
        ),
        (2, 2) => (
            "Your answers point to an active mind",
            "An active mind keeps you up at bedtime. Few clues point to warmth.",
            "An alert mind can hold off sleep, even in a comfortable bed.",
            "Write tomorrow's list an hour before bed, then dim the lights.",
            "Does my temperature drop at a steady pace at bedtime?",
        ),
        (2, _) => (
            "Your slow nights have no single pattern",
            "What holds off sleep changes from night to night.",
            "Stress, light, timing and warm bedding can all play a part. Changing nights often have more than one reason.",
            "Note your mood and room warmth at bedtime, then compare nights.",
            "Does my temperature drop at a steady pace at bedtime?",
        ),
        (_, q2) => (
            "Your answers point to tired mornings",
            match q2 {
                0 => "You wake up tired, and the first hour is the hardest.",
                1 => "You wake up tired, and it lasts into late morning.",
                2 => "You wake up tired, and it hits hardest mid-afternoon.",
                _ => "You wake up tired, and it lasts most of the day.",
            },
            "Temperature is one of many things that can shape a night. If fatigue persists, talk to a clinician.",
            "Rate your energy tomorrow and note how warm the bed felt.",
            "How much does my temperature change across the night?",
        ),
    };
    NightCopy {
        headline,
        pattern,
        why,
        tonight,
        ask,
    }
}
