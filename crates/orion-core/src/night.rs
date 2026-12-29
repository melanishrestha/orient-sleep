//! The one inferred night profile. Headline, score label, heat map, peak window and the
//! transition curve all read this table, so they cannot disagree. It is an inference from
//! quiz answers, never a measurement.

use serde::Serialize;

pub const NIGHT_SLOTS: usize = 16;
const NIGHT_START_MIN: usize = 22 * 60;
const SLOT_MIN: usize = 30;

/// How strongly the answers point to bed heat.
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
    pub window_label: String,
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
        return "Nothing in your answers points to heat here.";
    }
    let in_window = level >= if heat == HeatRole::Likely { 3 } else { 2 };
    if in_window {
        return match (q1, q2, kind) {
            (0, 3, _) => "Sudden heat, then a chill, can wake you.",
            (1, 2, _) => "A partner's movement or warmth can wake you here.",
            (2, 1, _) => "Cold feet or heavy covers can slow your cooling.",
            (_, _, StageKind::Onset) if heat == HeatRole::Likely => {
                "A warm bed slows the cooling that brings on sleep."
            }
            (_, _, StageKind::Onset) => "If the bed runs warm, sleep can take longer to come.",
            (_, _, StageKind::Deep) => "Trapped heat can cut deep sleep short.",
            (_, _, StageKind::Rem) if heat == HeatRole::Likely => {
                "Your body handles heat less well in REM, so a warm bed can wake you."
            }
            (_, _, StageKind::Rem) => {
                "Your body handles heat less well in REM. A warm bed could disturb you."
            }
            (_, _, StageKind::Light) => "Light sleep is easy to break if the bed runs warm.",
        };
    }
    if level > 0 {
        return "Some heat is possible around here.";
    }
    match kind {
        StageKind::Onset => "Your body cools down to fall asleep.",
        StageKind::Deep => "A cool bed helps deep sleep last.",
        StageKind::Rem => "A cool bed helps you stay asleep in REM.",
        StageKind::Light => "Light sleep. Brief wake-ups are normal.",
    }
}

/// The profile for one Q1 x Q2 pair. These two answers alone decide the cause and the timing.
pub fn night_profile(q1: usize, q2: usize) -> NightProfile {
    let (q1, q2) = clamp_pair(q1, q2);
    use HeatRole::{Likely, Possible, Unlikely};

    // Base match percent, heat window, and driver levels [trapped bed heat, heat in REM, slow cool-down].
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
        Likely => ("High", "Your answers point to heat", "Heat risk"),
        Possible => ("Moderate", "Heat could play a part", "Possible heat"),
        Unlikely => ("Low", "Heat looks unlikely", ""),
    };
    let (window_sub, measure) = match (q1, q2) {
        _ if heat == Unlikely => ("Nothing points to heat", "Rule Out Heat"),
        (0, 0) => ("When you said it gets warm", "Early-Night Heat"),
        (0, 1) => ("When you said it gets warm", "Mid-Night Heat"),
        (0, 2) => ("When you said it gets warm", "Pre-Wake Heat"),
        (0, _) => ("Typical. Sweats can come any time", "Heat Surges"),
        (2, _) => ("While you try to fall asleep", "Bedtime Cool-Down"),
        _ => ("Typical. When REM runs longer", "Heat in REM"),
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
        window_label: window.map_or_else(|| "None".into(), |w| clock_range(w.start, w.end)),
        window_sub,
        callout,
        measure,
        stages,
        slots,
        drivers: [
            Driver {
                label: "Trapped Bed Heat",
                level: drivers[0],
            },
            Driver {
                label: "Heat in REM",
                level: drivers[1],
            },
            Driver {
                label: "Slow Cool-Down",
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
            "Bed heat builds as you fall asleep",
            "You get too warm in the first two hours of the night.",
            "Your body sheds heat to fall asleep. Bedding that traps it keeps you warm through the first hours.",
            "Fold the duvet back 20 minutes before bed so trapped heat escapes.",
            "Did my temperature stay high in the first two hours?",
        ),
        (0, 1) => (
            "Bed heat builds through the night",
            "You get too warm in the middle of the night.",
            "Bedding traps body heat for hours. By the middle of the night it can cut deep sleep short.",
            "Use a lighter cover tonight and note when you kick it off.",
            "Did my temperature climb in the middle of the night?",
        ),
        (0, 2) => (
            "Bed heat peaks before you wake",
            "You get too warm in the last hour before waking.",
            "Body temperature starts to rise before you wake. A warm bed adds to it.",
            "Keep a light sheet in reach and swap to it if you wake early.",
            "Did my temperature rise early, before I woke?",
        ),
        (0, _) => (
            "Sudden heat is breaking your sleep",
            "Sudden hot flashes or sweats break up your night.",
            "Sudden heat, then a chill, can wake you. If night sweats persist, share the pattern with a clinician.",
            "Keep a light layer in reach and note the time of each sweat.",
            "What did my temperature do around each sweat?",
        ),
        (1, 0) => (
            "A warm bed may be waking you",
            "You wake at night and the bed feels warm.",
            "REM sleep runs longer later in the night, and your body handles heat less well in it. A warm bed can wake you then.",
            "Keep a light sheet nearby and swap to it if the bed feels warm.",
            "Did my temperature rise before I woke?",
        ),
        (1, 1) => (
            "A racing mind may keep you up",
            "You wake at night with a racing mind, so heat looks unlikely.",
            "Brief wake-ups are normal. An alert mind can stop you drifting off again.",
            "Keep a notepad by the bed and write the thought down.",
            "Does my temperature rule heat out?",
        ),
        (1, 2) => (
            "Sharing a bed may be waking you",
            "You wake when your partner moves or feels warm.",
            "Movement can break light sleep. A partner's body heat can also warm a shared bed.",
            "Try separate covers tonight and see if you wake less.",
            "Was it movement or heat that woke me?",
        ),
        (1, _) => (
            "Your wake-ups have no clear cause yet",
            "You wake at night without a clear trigger.",
            "Brief wake-ups are normal, and many things can cause more. Heat is one of them.",
            "Each time you wake, note the hour and whether you feel warm.",
            "Did my temperature change before I woke?",
        ),
        (2, 0) => (
            "A warm bed may delay your sleep",
            "A warm bed keeps you awake at bedtime.",
            "Your body cools down to fall asleep. A warm bed slows that.",
            "Fold the duvet back 20 minutes before bed so trapped heat escapes.",
            "How fast did I cool down in my first hour in bed?",
        ),
        (2, 1) => (
            "Cold feet or heavy covers delay sleep",
            "Cold feet or heavy blankets keep you awake at bedtime.",
            "Your body cools by sending heat out through warm hands and feet. Cold feet or heavy covers can slow that.",
            "Warm your feet for 10 minutes before bed in a cool room.",
            "How fast did I cool down in my first hour in bed?",
        ),
        (2, 2) => (
            "An active mind keeps you awake",
            "An active mind keeps you awake at bedtime, so heat looks unlikely.",
            "An alert mind can hold off sleep, even in a comfortable bed.",
            "Write tomorrow's list an hour before bed, then dim the lights.",
            "Does my temperature rule heat out?",
        ),
        (2, _) => (
            "Your slow nights have no single cause",
            "What keeps you awake at bedtime changes from night to night.",
            "Stress, light, timing and a warm bed can all delay sleep. Changing nights often have more than one cause.",
            "Note your bedtime, mood and room warmth, then compare nights.",
            "Did I cool down at a normal pace at bedtime?",
        ),
        (_, q2) => (
            "You sleep enough but wake up tired",
            match q2 {
                0 => "You wake up tired, and the first hour is the hardest.",
                1 => "You wake up tired, and it lasts into late morning.",
                2 => "You wake up tired, and it hits hardest mid-afternoon.",
                _ => "You wake up tired, and it lasts most of the day.",
            },
            "Many things can lighten sleep without fully waking you. A warm bed is one. If fatigue persists, talk to a clinician.",
            "Rate your energy tomorrow and note how warm the bed felt.",
            "Did heat disturb my sleep without waking me?",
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
