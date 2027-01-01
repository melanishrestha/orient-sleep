//! Pure-Rust WebAssembly engine exporting Orient Sleep quiz FSM, bandit policy, BH-FDR/DR analytics, and synthetic cohorts to Cloudflare Workers.

use orion_core::{
    all_branch_keys, branch_key_for_q1, deterministic_sleep_brief, is_safe_brief,
    is_valid_discount_tier, q2_for_branch, question_for_step, quiz_schema, QuizQuestion,
    SleepBrief, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, QUIZ_VERSION, RANDOM_HOLDOUT_PROB,
    TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use orion_stats::simulator::{generate_synthetic_dataset_with_batches, reminder_sent_at};
use orion_stats::{
    assign_discount_with_answers, compute_onboarding, onboarding::LandingCount,
    policy_allocation_summary, refit_from_observations, sequential_srm_evalue,
    simulate_answer_changes, stable_sort, visitor_timeline, AnswerChange, AssignmentDecision,
    BanditPolicy, BetaArm, CheckoutStart, ContextualPricingModel, LandingSource, LandingViews,
    OfferObservation, OnboardingInput, OnboardingReport, PolicyPoint, RecordEvent, RecordExposure,
    RecordOffer, RecordOrder, RecordVisit, SegmentKey, SrmCheck, SyntheticDataset, TeamReport,
};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde::Serialize;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeMap;

const SYNTHETIC_INITIAL_VISITORS: usize = 3600;
const SYNTHETIC_SEED: u64 = 2026_1229;
const MAX_SYNTHETIC_EXTRA_BATCHES: u32 = 22;
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[no_mangle]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr` must have been allocated by `wasm_alloc` or returned by `wasm_dispatch` with capacity `len`.
#[no_mangle]
pub unsafe extern "C" fn wasm_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        let _ = Vec::from_raw_parts(ptr, 0, len.max(1));
    }
}

/// # Safety
/// `req_ptr..req_ptr+req_len` must point to valid UTF-8 JSON bytes in linear memory.
#[no_mangle]
pub unsafe extern "C" fn wasm_dispatch(req_ptr: *const u8, req_len: usize) -> u64 {
    let input = if req_ptr.is_null() || req_len == 0 {
        ""
    } else {
        let bytes = std::slice::from_raw_parts(req_ptr, req_len);
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let boxed = dispatch_boxed(input);
    let len = boxed.len();
    let ptr = Box::into_raw(boxed) as *mut u8;
    ((ptr as u64) << 32) | (len as u64)
}

mod json_scan {
    use std::borrow::Cow;
    use std::collections::BTreeMap;

    const MAX_SKIP_DEPTH: usize = 64;
    pub type ScanResult<T> = Result<T, &'static str>;

    pub struct Cursor<'a> {
        b: &'a [u8],
        pos: usize,
    }

    fn is_delim(byte: Option<u8>) -> bool {
        matches!(
            byte,
            None | Some(b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']')
        )
    }

    fn hex_val(byte: u8) -> Option<u32> {
        match byte {
            b'0'..=b'9' => Some(u32::from(byte - b'0')),
            b'a'..=b'f' => Some(u32::from(byte - b'a') + 10),
            b'A'..=b'F' => Some(u32::from(byte - b'A') + 10),
            _ => None,
        }
    }

    fn parse_hex4(b: &[u8], pos: usize) -> ScanResult<u32> {
        let slice = b
            .get(pos..pos + 4)
            .ok_or("unterminated \\u escape in JSON string")?;
        let mut acc = 0_u32;
        for &ch in slice {
            let d = hex_val(ch).ok_or("invalid hex digit in \\u escape")?;
            acc = (acc << 4) | d;
        }
        Ok(acc)
    }

    #[inline(never)]
    fn decode_escape(b: &[u8], pos: &mut usize, out: &mut String) -> ScanResult<()> {
        let esc = b
            .get(*pos)
            .copied()
            .ok_or("unterminated escape in JSON string")?;
        *pos += 1;
        match esc {
            b'"' => out.push('"'),
            b'\\' => out.push('\\'),
            b'/' => out.push('/'),
            b'b' => out.push('\u{08}'),
            b'f' => out.push('\u{0c}'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => {
                let code = parse_hex4(b, *pos)?;
                *pos += 4;
                if (0xD800..=0xDBFF).contains(&code) {
                    if b.get(*pos..*pos + 2) != Some(b"\\u") {
                        return Err("unpaired high surrogate in JSON string");
                    }
                    *pos += 2;
                    let low = parse_hex4(b, *pos)?;
                    *pos += 4;
                    if !(0xDC00..=0xDFFF).contains(&low) {
                        return Err("invalid low surrogate in JSON string");
                    }
                    let cp = 0x10000 + (((code - 0xD800) << 10) | (low - 0xDC00));
                    let ch = char::from_u32(cp).ok_or("invalid Unicode scalar in JSON string")?;
                    out.push(ch);
                } else if (0xDC00..=0xDFFF).contains(&code) {
                    return Err("unpaired low surrogate in JSON string");
                } else {
                    let ch = char::from_u32(code).ok_or("invalid Unicode scalar in JSON string")?;
                    out.push(ch);
                }
            }
            _ => return Err("invalid escape sequence in JSON string"),
        }
        Ok(())
    }

    impl<'a> Cursor<'a> {
        pub fn new(s: &'a str) -> Self {
            Self {
                b: s.as_bytes(),
                pos: 0,
            }
        }

        pub fn skip_ws(&mut self) {
            while let Some(&c) = self.b.get(self.pos) {
                if matches!(c, b' ' | b'\t' | b'\r' | b'\n') {
                    self.pos += 1;
                } else {
                    break;
                }
            }
        }

        #[inline(never)]
        pub fn expect_byte(&mut self, expected: u8) -> ScanResult<()> {
            self.skip_ws();
            if self.b.get(self.pos).copied() == Some(expected) {
                self.pos += 1;
                Ok(())
            } else {
                Err("unexpected token in JSON")
            }
        }

        #[inline(never)]
        pub fn finish(&mut self) -> ScanResult<()> {
            self.skip_ws();
            if self.pos == self.b.len() {
                Ok(())
            } else {
                Err("trailing tokens after JSON value")
            }
        }

        pub fn consume_null(&mut self) -> bool {
            self.skip_ws();
            if self.b.get(self.pos..self.pos + 4) == Some(b"null")
                && is_delim(self.b.get(self.pos + 4).copied())
            {
                self.pos += 4;
                true
            } else {
                false
            }
        }

        #[inline(never)]
        pub fn read_bool(&mut self) -> ScanResult<bool> {
            self.skip_ws();
            if self.b.get(self.pos..self.pos + 4) == Some(b"true")
                && is_delim(self.b.get(self.pos + 4).copied())
            {
                self.pos += 4;
                Ok(true)
            } else if self.b.get(self.pos..self.pos + 5) == Some(b"false")
                && is_delim(self.b.get(self.pos + 5).copied())
            {
                self.pos += 5;
                Ok(false)
            } else {
                Err("expected boolean")
            }
        }

        #[inline(never)]
        fn read_str_escaped(&mut self, start: usize) -> ScanResult<Cow<'a, str>> {
            let prefix = std::str::from_utf8(&self.b[start..self.pos])
                .map_err(|_| "invalid UTF-8 in JSON string")?;
            let mut out = String::with_capacity(prefix.len() + 16);
            out.push_str(prefix);
            while self.pos < self.b.len() {
                let seg_start = self.pos;
                while let Some(&c) = self.b.get(self.pos) {
                    if c == b'"' || c == b'\\' || c < 0x20 {
                        break;
                    }
                    self.pos += 1;
                }
                let seg = std::str::from_utf8(&self.b[seg_start..self.pos])
                    .map_err(|_| "invalid UTF-8 in JSON string")?;
                out.push_str(seg);
                let Some(&c) = self.b.get(self.pos) else {
                    return Err("unterminated JSON string");
                };
                if c == b'"' {
                    self.pos += 1;
                    return Ok(Cow::Owned(out));
                }
                if c < 0x20 {
                    return Err("unescaped control character in JSON string");
                }
                self.pos += 1;
                decode_escape(self.b, &mut self.pos, &mut out)?;
            }
            Err("unterminated JSON string")
        }

        #[inline(never)]
        pub fn read_str_cow(&mut self) -> ScanResult<Cow<'a, str>> {
            self.expect_byte(b'"')?;
            let start = self.pos;
            while let Some(&c) = self.b.get(self.pos) {
                if c == b'"' {
                    let s = std::str::from_utf8(&self.b[start..self.pos])
                        .map_err(|_| "invalid UTF-8 in JSON string")?;
                    self.pos += 1;
                    return Ok(Cow::Borrowed(s));
                }
                if c == b'\\' {
                    return self.read_str_escaped(start);
                }
                if c < 0x20 {
                    return Err("unescaped control character in JSON string");
                }
                self.pos += 1;
            }
            Err("unterminated JSON string")
        }

        #[inline(never)]
        pub fn read_string(&mut self) -> ScanResult<String> {
            self.read_str_cow().map(Cow::into_owned)
        }

        #[inline(never)]
        fn scan_number_slice(&mut self) -> ScanResult<&'a str> {
            self.skip_ws();
            let start = self.pos;
            if self.b.get(self.pos) == Some(&b'-') {
                self.pos += 1;
            }
            match self.b.get(self.pos).copied() {
                Some(b'0') => {
                    self.pos += 1;
                    if matches!(self.b.get(self.pos), Some(b'0'..=b'9')) {
                        return Err("leading zero in JSON number");
                    }
                }
                Some(b'1'..=b'9') => {
                    self.pos += 1;
                    while matches!(self.b.get(self.pos), Some(b'0'..=b'9')) {
                        self.pos += 1;
                    }
                }
                _ => return Err("expected JSON number"),
            }
            if self.b.get(self.pos) == Some(&b'.') {
                self.pos += 1;
                let frac_start = self.pos;
                while matches!(self.b.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
                if self.pos == frac_start {
                    return Err("expected digit after decimal point");
                }
            }
            if matches!(self.b.get(self.pos), Some(b'e' | b'E')) {
                self.pos += 1;
                if matches!(self.b.get(self.pos), Some(b'+' | b'-')) {
                    self.pos += 1;
                }
                let exp_start = self.pos;
                while matches!(self.b.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
                if self.pos == exp_start {
                    return Err("expected digit in exponent");
                }
            }
            std::str::from_utf8(&self.b[start..self.pos])
                .map_err(|_| "invalid UTF-8 in JSON number")
        }

        #[inline(never)]
        pub fn read_i64(&mut self) -> ScanResult<i64> {
            self.scan_number_slice()?
                .parse::<i64>()
                .map_err(|_| "expected integer")
        }

        #[inline(never)]
        pub fn read_u32(&mut self) -> ScanResult<u32> {
            self.scan_number_slice()?
                .parse::<u32>()
                .map_err(|_| "expected non-negative u32 integer")
        }

        #[inline(never)]
        pub fn read_usize(&mut self) -> ScanResult<usize> {
            self.scan_number_slice()?
                .parse::<usize>()
                .map_err(|_| "expected non-negative integer")
        }

        #[inline(never)]
        pub fn read_f64(&mut self) -> ScanResult<f64> {
            let v: f64 = self
                .scan_number_slice()?
                .parse()
                .map_err(|_| "expected finite number")?;
            if v.is_finite() {
                Ok(v)
            } else {
                Err("number out of finite f64 range")
            }
        }

        #[inline(never)]
        pub fn read_opt_string(&mut self) -> ScanResult<Option<String>> {
            if self.consume_null() {
                Ok(None)
            } else {
                self.read_string().map(Some)
            }
        }

        #[inline(never)]
        pub fn read_opt_i64(&mut self) -> ScanResult<Option<i64>> {
            if self.consume_null() {
                Ok(None)
            } else {
                self.read_i64().map(Some)
            }
        }

        #[inline(never)]
        pub fn read_opt_usize(&mut self) -> ScanResult<Option<usize>> {
            if self.consume_null() {
                Ok(None)
            } else {
                self.read_usize().map(Some)
            }
        }

        #[inline(never)]
        pub fn read_opt_f64(&mut self) -> ScanResult<Option<f64>> {
            if self.consume_null() {
                Ok(None)
            } else {
                self.read_f64().map(Some)
            }
        }

        #[inline(never)]
        pub fn begin_object(&mut self) -> ScanResult<bool> {
            self.expect_byte(b'{')?;
            self.skip_ws();
            if self.b.get(self.pos).copied() == Some(b'}') {
                self.pos += 1;
                Ok(false)
            } else {
                Ok(true)
            }
        }

        #[inline(never)]
        pub fn next_key(&mut self, first: &mut bool) -> ScanResult<Option<Cow<'a, str>>> {
            if *first {
                *first = false;
            } else {
                self.skip_ws();
                match self.b.get(self.pos).copied() {
                    Some(b',') => self.pos += 1,
                    Some(b'}') => {
                        self.pos += 1;
                        return Ok(None);
                    }
                    _ => return Err("expected `,` or `}` in JSON object"),
                }
            }
            let key = self.read_str_cow()?;
            self.expect_byte(b':')?;
            Ok(Some(key))
        }

        #[inline(never)]
        pub fn begin_array(&mut self) -> ScanResult<bool> {
            self.expect_byte(b'[')?;
            self.skip_ws();
            if self.b.get(self.pos).copied() == Some(b']') {
                self.pos += 1;
                Ok(false)
            } else {
                Ok(true)
            }
        }

        #[inline(never)]
        pub fn next_elem(&mut self, first: &mut bool) -> ScanResult<bool> {
            if *first {
                *first = false;
                Ok(true)
            } else {
                self.skip_ws();
                match self.b.get(self.pos).copied() {
                    Some(b',') => {
                        self.pos += 1;
                        Ok(true)
                    }
                    Some(b']') => {
                        self.pos += 1;
                        Ok(false)
                    }
                    _ => Err("expected `,` or `]` in JSON array"),
                }
            }
        }

        #[inline(never)]
        pub fn skip_value(&mut self) -> ScanResult<()> {
            self.skip_value_depth(0)
        }

        #[inline(never)]
        fn skip_value_depth(&mut self, depth: usize) -> ScanResult<()> {
            if depth > MAX_SKIP_DEPTH {
                return Err("JSON nesting depth limit exceeded");
            }
            self.skip_ws();
            match self.b.get(self.pos).copied() {
                Some(b'"') => {
                    let _ = self.read_str_cow()?;
                    Ok(())
                }
                Some(b'{') => {
                    if self.begin_object()? {
                        let mut first = true;
                        while self.next_key(&mut first)?.is_some() {
                            self.skip_value_depth(depth + 1)?;
                        }
                    }
                    Ok(())
                }
                Some(b'[') => {
                    if self.begin_array()? {
                        let mut first = true;
                        while self.next_elem(&mut first)? {
                            self.skip_value_depth(depth + 1)?;
                        }
                    }
                    Ok(())
                }
                Some(b't' | b'f') => {
                    let _ = self.read_bool()?;
                    Ok(())
                }
                Some(b'n') => {
                    if self.consume_null() {
                        Ok(())
                    } else {
                        Err("invalid JSON literal")
                    }
                }
                Some(b'-' | b'0'..=b'9') => {
                    let _ = self.scan_number_slice()?;
                    Ok(())
                }
                _ => Err("expected valid JSON value"),
            }
        }

        #[inline(never)]
        pub fn read_raw_slice(&mut self) -> ScanResult<&'a str> {
            self.skip_ws();
            let start = self.pos;
            self.skip_value()?;
            std::str::from_utf8(&self.b[start..self.pos])
                .map_err(|_| "invalid UTF-8 in JSON payload")
        }

        #[inline(never)]
        pub fn read_answers_map(&mut self) -> ScanResult<BTreeMap<usize, usize>> {
            let mut out = BTreeMap::new();
            if self.begin_object()? {
                let mut first = true;
                while let Some(k) = self.next_key(&mut first)? {
                    let step = k.parse::<usize>().map_err(|_| "invalid answer step key")?;
                    let ans = self.read_usize()?;
                    out.insert(step, ans);
                }
            }
            Ok(out)
        }

        #[inline(never)]
        pub fn read_string_i64_map(&mut self) -> ScanResult<BTreeMap<String, i64>> {
            let mut out = BTreeMap::new();
            if self.begin_object()? {
                let mut first = true;
                while let Some(k) = self.next_key(&mut first)? {
                    let val = self.read_i64()?;
                    out.insert(k.into_owned(), val);
                }
            }
            Ok(out)
        }

        #[inline(never)]
        pub fn read_f64_vec(&mut self) -> ScanResult<Vec<f64>> {
            let mut out = Vec::new();
            if self.begin_array()? {
                let mut first = true;
                while self.next_elem(&mut first)? {
                    out.push(self.read_f64()?);
                }
            }
            Ok(out)
        }

        #[inline(never)]
        pub fn read_string_vec(&mut self) -> ScanResult<Vec<String>> {
            let mut out = Vec::new();
            if self.begin_array()? {
                let mut first = true;
                while self.next_elem(&mut first)? {
                    out.push(self.read_string()?);
                }
            }
            Ok(out)
        }

        #[inline(never)]
        pub fn read_usize_slice(&mut self, out: &mut [usize]) -> ScanResult<()> {
            let expected_len = out.len();
            let mut count = 0_usize;
            if self.begin_array()? {
                let mut first = true;
                while self.next_elem(&mut first)? {
                    let val = self.read_usize()?;
                    let slot = out.get_mut(count).ok_or("array length mismatch")?;
                    *slot = val;
                    count += 1;
                }
            }
            if count != expected_len {
                return Err("array length mismatch");
            }
            Ok(())
        }

        #[inline(never)]
        pub fn read_opt_f64_arr6(&mut self) -> ScanResult<Option<[f64; 6]>> {
            if self.consume_null() {
                return Ok(None);
            }
            let mut out = [0.0_f64; 6];
            let mut count = 0_usize;
            if self.begin_array()? {
                let mut first = true;
                while self.next_elem(&mut first)? {
                    let val = self.read_f64()?;
                    let slot = out
                        .get_mut(count)
                        .ok_or("expected 6 elements for `hierarchical_priors`")?;
                    *slot = val;
                    count += 1;
                }
            }
            if count != 6 {
                return Err("expected 6 elements for `hierarchical_priors`");
            }
            Ok(Some(out))
        }
    }
}

mod de_input {
    use super::json_scan::{Cursor, ScanResult};
    use super::{
        AnswerChange, BTreeMap, BanditPolicy, BetaArm, CheckoutStart, ContextualPricingModel,
        LandingCount, LandingViews, OfferObservation, PolicyPoint, RecordEvent, RecordExposure,
        RecordOffer, RecordOrder, RecordVisit, SegmentKey, SleepBrief,
    };

    #[inline(never)]
    fn req<T>(v: Option<T>) -> ScanResult<T> {
        v.ok_or("missing required field")
    }

    fn parse_array<T>(
        c: &mut Cursor<'_>,
        parse_elem: fn(&mut Cursor<'_>) -> ScanResult<T>,
    ) -> ScanResult<Vec<T>> {
        let mut out = Vec::new();
        if c.begin_array()? {
            let mut first = true;
            while c.next_elem(&mut first)? {
                out.push(parse_elem(c)?);
            }
        }
        Ok(out)
    }

    #[inline(never)]
    pub fn parse_sleep_brief(c: &mut Cursor<'_>) -> ScanResult<SleepBrief> {
        let (
            mut headline,
            mut pattern_summary,
            mut physiology_insight,
            mut patch_value,
            mut tonight_experiment,
            mut advisor_question,
            mut curve_profile,
            mut result_source,
            mut model_id,
        ) = (None, None, None, None, None, None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "headline" => headline = Some(c.read_string()?),
                    "pattern_summary" => pattern_summary = Some(c.read_string()?),
                    "physiology_insight" => physiology_insight = Some(c.read_string()?),
                    "patch_value" => patch_value = Some(c.read_string()?),
                    "tonight_experiment" => tonight_experiment = Some(c.read_string()?),
                    "advisor_question" => advisor_question = Some(c.read_string()?),
                    "curve_profile" => curve_profile = Some(c.read_string()?),
                    "result_source" => result_source = Some(c.read_string()?),
                    "model_id" => model_id = Some(c.read_string()?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(SleepBrief {
            headline: req(headline)?,
            pattern_summary: req(pattern_summary)?,
            physiology_insight: req(physiology_insight)?,
            patch_value: req(patch_value)?,
            tonight_experiment: req(tonight_experiment)?,
            advisor_question: req(advisor_question)?,
            curve_profile: req(curve_profile)?,
            result_source: req(result_source)?,
            model_id: req(model_id)?,
        })
    }

    #[inline(never)]
    fn parse_beta_arm(c: &mut Cursor<'_>) -> ScanResult<BetaArm> {
        let (mut discount_cents, mut alpha, mut beta) = (None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "discount_cents" => discount_cents = Some(c.read_i64()?),
                    "alpha" => alpha = Some(c.read_f64()?),
                    "beta" => beta = Some(c.read_f64()?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(BetaArm {
            discount_cents: req(discount_cents)?,
            alpha: req(alpha)?,
            beta: req(beta)?,
        })
    }

    #[inline(never)]
    fn parse_contextual_model(c: &mut Cursor<'_>) -> ScanResult<ContextualPricingModel> {
        let (
            mut intercept,
            mut weights,
            mut temperature,
            mut calibration_bias,
            mut chol_l,
            mut trained_n,
            mut cv_roc_auc,
            mut cv_brier,
        ) = (None, None, None, None, None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "intercept" => intercept = Some(c.read_f64()?),
                    "weights" => weights = Some(c.read_f64_vec()?),
                    "temperature" => temperature = Some(c.read_f64()?),
                    "calibration_bias" => calibration_bias = c.read_opt_f64()?,
                    "chol_l" => {
                        if !c.consume_null() {
                            chol_l = Some(c.read_f64_vec()?);
                        }
                    }
                    "trained_n" => trained_n = Some(c.read_usize()?),
                    "cv_roc_auc" => cv_roc_auc = Some(c.read_f64()?),
                    "cv_brier" => cv_brier = Some(c.read_f64()?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(ContextualPricingModel {
            intercept: req(intercept)?,
            weights: req(weights)?,
            temperature: req(temperature)?,
            calibration_bias: calibration_bias.unwrap_or(0.0),
            chol_l: chol_l.unwrap_or_default(),
            trained_n: req(trained_n)?,
            cv_roc_auc: req(cv_roc_auc)?,
            cv_brier: req(cv_brier)?,
        })
    }

    #[inline(never)]
    pub fn parse_bandit_policy(c: &mut Cursor<'_>) -> ScanResult<BanditPolicy> {
        let (
            mut policy_version,
            mut prior_alpha,
            mut prior_beta,
            mut arms,
            mut contextual_model,
            mut hierarchical_priors,
        ) = (None, None, None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "policy_version" => policy_version = Some(c.read_string()?),
                    "prior_alpha" => prior_alpha = Some(c.read_f64()?),
                    "prior_beta" => prior_beta = Some(c.read_f64()?),
                    "arms" => {
                        let mut map = BTreeMap::new();
                        if c.begin_object()? {
                            let mut f_arm = true;
                            while let Some(seg_k) = c.next_key(&mut f_arm)? {
                                let seg = SegmentKey::from_str_key(seg_k.as_ref())
                                    .ok_or("unknown segment key")?;
                                map.insert(seg, parse_array(c, parse_beta_arm)?);
                            }
                        }
                        arms = Some(map);
                    }
                    "contextual_model" => {
                        if !c.consume_null() {
                            contextual_model = Some(parse_contextual_model(c)?);
                        }
                    }
                    "hierarchical_priors" => hierarchical_priors = c.read_opt_f64_arr6()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(BanditPolicy::from_parts(
            req(policy_version)?,
            req(prior_alpha)?,
            req(prior_beta)?,
            req(arms)?,
            contextual_model,
            hierarchical_priors,
        ))
    }

    #[inline(never)]
    pub fn parse_raw_observation(c: &mut Cursor<'_>) -> ScanResult<OfferObservation> {
        let (mut answers, mut discount_cents, mut converted_7d, mut age_days) =
            (None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "answers" => answers = Some(c.read_answers_map()?),
                    "discount_cents" => discount_cents = Some(c.read_i64()?),
                    "converted_7d" => converted_7d = Some(c.read_bool()?),
                    "age_days" => age_days = c.read_opt_f64()?,
                    _ => c.skip_value()?,
                }
            }
        }
        let answers = req(answers)?;
        Ok(OfferObservation::from_answers_with_age(
            &answers,
            req(discount_cents)?,
            req(converted_7d)?,
            age_days,
        ))
    }

    #[inline(never)]
    fn parse_real_visit(c: &mut Cursor<'_>) -> ScanResult<RecordVisit> {
        let (
            mut visit_id,
            mut visitor_id,
            mut started_at,
            mut utm_source,
            mut utm_medium,
            mut utm_campaign,
            mut utm_content,
            mut ad_id,
            mut referrer,
            mut is_synthetic,
        ) = (None, None, None, None, None, None, None, None, None, false);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "visit_id" => visit_id = Some(c.read_string()?),
                    "visitor_id" => visitor_id = Some(c.read_string()?),
                    "started_at" => started_at = Some(c.read_i64()?),
                    "utm_source" => utm_source = c.read_opt_string()?,
                    "utm_medium" => utm_medium = c.read_opt_string()?,
                    "utm_campaign" => utm_campaign = c.read_opt_string()?,
                    "utm_content" => utm_content = c.read_opt_string()?,
                    "ad_id" => ad_id = c.read_opt_string()?,
                    "referrer" => referrer = c.read_opt_string()?,
                    "is_synthetic" => is_synthetic = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(RecordVisit {
            visit_id: req(visit_id)?,
            visitor_id: req(visitor_id)?,
            started_at: req(started_at)?,
            utm_source,
            utm_medium,
            utm_campaign,
            utm_content,
            ad_id,
            referrer,
            is_synthetic,
        })
    }

    #[inline(never)]
    fn parse_real_exposure(c: &mut Cursor<'_>) -> ScanResult<RecordExposure> {
        let (
            mut attempt_id,
            mut visit_id,
            mut visitor_id,
            mut step_index,
            mut question_key,
            mut branch_key,
            mut shown_at,
            mut answered_at,
            mut answer_index,
            mut latency_ms,
            mut is_synthetic,
        ) = (
            None, None, None, None, None, None, None, None, None, None, false,
        );
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "attempt_id" => attempt_id = Some(c.read_string()?),
                    "visit_id" => visit_id = Some(c.read_string()?),
                    "visitor_id" => visitor_id = Some(c.read_string()?),
                    "step_index" => step_index = Some(c.read_usize()?),
                    "question_key" => question_key = Some(c.read_string()?),
                    "branch_key" => branch_key = Some(c.read_string()?),
                    "shown_at" => shown_at = Some(c.read_i64()?),
                    "answered_at" => answered_at = c.read_opt_i64()?,
                    "answer_index" => answer_index = c.read_opt_usize()?,
                    "latency_ms" => latency_ms = c.read_opt_i64()?,
                    "is_synthetic" => is_synthetic = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(RecordExposure {
            attempt_id: req(attempt_id)?,
            visit_id: req(visit_id)?,
            visitor_id: req(visitor_id)?,
            step_index: req(step_index)?,
            question_key: req(question_key)?,
            branch_key: req(branch_key)?,
            shown_at: req(shown_at)?,
            answered_at,
            answer_index,
            latency_ms,
            is_synthetic,
        })
    }

    #[inline(never)]
    fn parse_real_offer(c: &mut Cursor<'_>) -> ScanResult<RecordOffer> {
        let (
            mut offer_id,
            mut attempt_id,
            mut visit_id,
            mut person_id,
            mut email,
            mut offer_code,
            mut arm,
            mut discount_cents,
            mut list_price_cents,
            mut final_price_cents,
            mut propensity_score,
            mut policy_version,
            mut answers,
            mut offered_at,
            mut reminder_opt_in,
            mut unsubscribed,
            mut reminder_status,
            mut is_exploration,
            mut is_retake_return,
            mut is_synthetic,
        ) = (
            None, None, None, None, None, None, None, None, None, None, None, None, None, None,
            false, false, None, false, false, false,
        );
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "offer_id" => offer_id = Some(c.read_string()?),
                    "attempt_id" => attempt_id = Some(c.read_string()?),
                    "visit_id" => visit_id = Some(c.read_string()?),
                    "person_id" => person_id = Some(c.read_string()?),
                    "email" => email = Some(c.read_string()?),
                    "offer_code" => offer_code = Some(c.read_string()?),
                    "arm" => arm = Some(c.read_string()?),
                    "discount_cents" => discount_cents = Some(c.read_i64()?),
                    "list_price_cents" => list_price_cents = Some(c.read_i64()?),
                    "final_price_cents" => final_price_cents = Some(c.read_i64()?),
                    "propensity_score" => propensity_score = Some(c.read_f64()?),
                    "policy_version" => policy_version = Some(c.read_string()?),
                    "answers" => answers = Some(c.read_answers_map()?),
                    "offered_at" => offered_at = Some(c.read_i64()?),
                    "reminder_opt_in" => reminder_opt_in = c.read_bool()?,
                    "unsubscribed" => unsubscribed = c.read_bool()?,
                    "reminder_status" => reminder_status = Some(c.read_string()?),
                    "is_exploration" => is_exploration = c.read_bool()?,
                    "is_retake_return" => is_retake_return = c.read_bool()?,
                    "is_synthetic" => is_synthetic = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        let answers = answers.unwrap_or_default();
        let segment_key = SegmentKey::from_answers(&answers);
        Ok(RecordOffer {
            offer_id: req(offer_id)?,
            attempt_id: req(attempt_id)?,
            visit_id: req(visit_id)?,
            person_id: req(person_id)?,
            email: req(email)?,
            offer_code: req(offer_code)?,
            arm: req(arm)?,
            discount_cents: req(discount_cents)?,
            list_price_cents: req(list_price_cents)?,
            final_price_cents: req(final_price_cents)?,
            propensity_score: req(propensity_score)?,
            policy_version: req(policy_version)?,
            segment_key,
            answers,
            offered_at: req(offered_at)?,
            reminder_opt_in,
            unsubscribed,
            reminder_status: reminder_status.unwrap_or_default(),
            is_exploration,
            is_retake_return,
            is_synthetic,
        })
    }

    #[inline(never)]
    fn parse_real_order(c: &mut Cursor<'_>) -> ScanResult<RecordOrder> {
        let (
            mut order_id,
            mut offer_id,
            mut person_id,
            mut visit_id,
            mut offer_code,
            mut list_price_cents,
            mut discount_cents,
            mut net_paid_cents,
            mut cogs_cents,
            mut ordered_at,
            mut advisor_call_booked,
            mut system_ordered,
            mut system_revenue_cents,
            mut is_synthetic,
        ) = (
            None, None, None, None, None, None, None, None, None, None, false, false, 0_i64, false,
        );
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "order_id" => order_id = Some(c.read_string()?),
                    "offer_id" => offer_id = Some(c.read_string()?),
                    "person_id" => person_id = Some(c.read_string()?),
                    "visit_id" => visit_id = Some(c.read_string()?),
                    "offer_code" => offer_code = Some(c.read_string()?),
                    "list_price_cents" => list_price_cents = Some(c.read_i64()?),
                    "discount_cents" => discount_cents = Some(c.read_i64()?),
                    "net_paid_cents" => net_paid_cents = Some(c.read_i64()?),
                    "cogs_cents" => cogs_cents = Some(c.read_i64()?),
                    "ordered_at" => ordered_at = Some(c.read_i64()?),
                    "advisor_call_booked" => advisor_call_booked = c.read_bool()?,
                    "system_ordered" => system_ordered = c.read_bool()?,
                    "system_revenue_cents" => system_revenue_cents = c.read_i64()?,
                    "is_synthetic" => is_synthetic = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(RecordOrder {
            order_id: req(order_id)?,
            offer_id: req(offer_id)?,
            person_id: req(person_id)?,
            visit_id: req(visit_id)?,
            offer_code: req(offer_code)?,
            list_price_cents: req(list_price_cents)?,
            discount_cents: req(discount_cents)?,
            net_paid_cents: req(net_paid_cents)?,
            cogs_cents: req(cogs_cents)?,
            ordered_at: req(ordered_at)?,
            advisor_call_booked,
            system_ordered,
            system_revenue_cents,
            is_synthetic,
        })
    }

    #[inline(never)]
    fn parse_real_event(c: &mut Cursor<'_>) -> ScanResult<RecordEvent> {
        let (
            mut event_id,
            mut person_id,
            mut visit_id,
            mut offer_id,
            mut event_type,
            mut occurred_at,
            mut is_synthetic,
        ) = (None, None, None, None, None, None, false);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "event_id" => event_id = Some(c.read_string()?),
                    "person_id" => person_id = c.read_opt_string()?,
                    "visit_id" => visit_id = c.read_opt_string()?,
                    "offer_id" => offer_id = c.read_opt_string()?,
                    "event_type" => event_type = Some(c.read_string()?),
                    "occurred_at" => occurred_at = Some(c.read_i64()?),
                    "is_synthetic" => is_synthetic = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(RecordEvent {
            event_id: req(event_id)?,
            person_id,
            visit_id,
            offer_id,
            event_type: req(event_type)?,
            occurred_at: req(occurred_at)?,
            is_synthetic,
        })
    }

    #[inline(never)]
    fn parse_policy_point(c: &mut Cursor<'_>) -> ScanResult<PolicyPoint> {
        let mut out = PolicyPoint::default();
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "policy_version" => out.policy_version = c.read_string()?,
                    "day_index" => out.day_index = c.read_usize()?,
                    "timestamp_ms" => out.timestamp_ms = c.read_i64()?,
                    "mature_observations" => out.mature_observations = c.read_usize()?,
                    "share_300" => out.share_300 = c.read_f64()?,
                    "share_600" => out.share_600 = c.read_f64()?,
                    "share_1000" => out.share_1000 = c.read_f64()?,
                    "bandit_net_contribution_cents" => {
                        out.bandit_net_contribution_cents = c.read_f64()?
                    }
                    "random_net_contribution_cents" => {
                        out.random_net_contribution_cents = c.read_f64()?
                    }
                    "segment_winners" => {
                        if !c.consume_null() {
                            out.segment_winners = c.read_string_i64_map()?;
                        }
                    }
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(out)
    }

    #[inline(never)]
    fn parse_answer_change(c: &mut Cursor<'_>) -> ScanResult<AnswerChange> {
        let (mut attempt_id, mut question_key, mut from_answer, mut to_answer) =
            (None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "attempt_id" => attempt_id = Some(c.read_string()?),
                    "question_key" => question_key = Some(c.read_string()?),
                    "from_answer" => from_answer = Some(c.read_usize()?),
                    "to_answer" => to_answer = Some(c.read_usize()?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(AnswerChange {
            attempt_id: req(attempt_id)?,
            question_key: req(question_key)?,
            from_answer: req(from_answer)?,
            to_answer: req(to_answer)?,
        })
    }

    #[inline(never)]
    fn parse_checkout_start(c: &mut Cursor<'_>) -> ScanResult<CheckoutStart> {
        let (mut offer_id, mut started_at) = (None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "offer_id" => offer_id = Some(c.read_string()?),
                    "started_at" => started_at = Some(c.read_i64()?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(CheckoutStart {
            offer_id: req(offer_id)?,
            started_at: req(started_at)?,
        })
    }

    #[inline(never)]
    fn parse_landing_count(c: &mut Cursor<'_>) -> ScanResult<LandingCount> {
        let (mut source, mut views, mut settled_views) = (None, None, 0_usize);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "source" => source = Some(c.read_string()?),
                    "views" => views = Some(c.read_usize()?),
                    "settled_views" => settled_views = c.read_usize()?,
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(LandingCount {
            source: req(source)?,
            views: req(views)?,
            settled_views,
        })
    }

    #[inline(never)]
    fn parse_landing_views(c: &mut Cursor<'_>) -> ScanResult<LandingViews> {
        let (mut recorded_since, mut settled_before, mut by_source) = (None, 0_i64, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "recorded_since" => recorded_since = Some(c.read_i64()?),
                    "settled_before" => settled_before = c.read_i64()?,
                    "by_source" => by_source = Some(parse_array(c, parse_landing_count)?),
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(LandingViews {
            recorded_since: req(recorded_since)?,
            settled_before,
            by_source: req(by_source)?,
        })
    }

    pub struct OnboardingSignals {
        pub answer_changes: Vec<AnswerChange>,
        pub checkout_starts: Vec<CheckoutStart>,
        pub repeat_attempt_ids: Vec<String>,
        pub landing: Option<LandingViews>,
    }

    #[inline(never)]
    fn parse_onboarding_signals(c: &mut Cursor<'_>) -> ScanResult<OnboardingSignals> {
        let (mut answer_changes, mut checkout_starts, mut repeat_attempt_ids, mut landing) =
            (None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "answer_changes" => answer_changes = Some(parse_array(c, parse_answer_change)?),
                    "checkout_starts" => {
                        checkout_starts = Some(parse_array(c, parse_checkout_start)?)
                    }
                    "repeat_attempt_ids" => repeat_attempt_ids = Some(c.read_string_vec()?),
                    "landing" => {
                        if !c.consume_null() {
                            landing = Some(parse_landing_views(c)?);
                        }
                    }
                    _ => c.skip_value()?,
                }
            }
        }
        Ok(OnboardingSignals {
            answer_changes: req(answer_changes)?,
            checkout_starts: req(checkout_starts)?,
            repeat_attempt_ids: req(repeat_attempt_ids)?,
            landing,
        })
    }

    pub struct ValidateAnswerInput {
        pub current_answers: BTreeMap<usize, usize>,
        pub step_index: usize,
        pub answer_index: usize,
    }

    #[inline(never)]
    pub fn parse_validate_answer(payload: &str) -> ScanResult<ValidateAnswerInput> {
        let mut c = Cursor::new(payload);
        let (mut current_answers, mut step_index, mut answer_index) = (None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "current_answers" => current_answers = Some(c.read_answers_map()?),
                    "step_index" => step_index = Some(c.read_usize()?),
                    "answer_index" => answer_index = Some(c.read_usize()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok(ValidateAnswerInput {
            current_answers: req(current_answers)?,
            step_index: req(step_index)?,
            answer_index: req(answer_index)?,
        })
    }

    #[inline(never)]
    pub fn parse_answers_payload(payload: &str) -> ScanResult<BTreeMap<usize, usize>> {
        let mut c = Cursor::new(payload);
        let mut answers = None;
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "answers" => answers = Some(c.read_answers_map()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        req(answers)
    }

    #[inline(never)]
    pub fn parse_brief_payload(payload: &str) -> ScanResult<SleepBrief> {
        let mut c = Cursor::new(payload);
        let mut brief = None;
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "brief" => brief = Some(parse_sleep_brief(&mut c)?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        req(brief)
    }

    #[inline(never)]
    pub fn parse_version_payload(payload: &str) -> ScanResult<String> {
        let mut c = Cursor::new(payload);
        let mut version = None;
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "version" => version = Some(c.read_string()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        req(version)
    }

    pub struct AssignDiscountInput {
        pub policy: BanditPolicy,
        pub answers: BTreeMap<usize, usize>,
        pub seed_lo: u32,
        pub seed_hi: u32,
    }

    #[inline(never)]
    pub fn parse_assign_discount(payload: &str) -> ScanResult<AssignDiscountInput> {
        let mut c = Cursor::new(payload);
        let (mut policy, mut answers, mut seed_lo, mut seed_hi) = (None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "policy" => policy = Some(parse_bandit_policy(&mut c)?),
                    "answers" => answers = Some(c.read_answers_map()?),
                    "seed_lo" => seed_lo = Some(c.read_u32()?),
                    "seed_hi" => seed_hi = Some(c.read_u32()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok(AssignDiscountInput {
            policy: req(policy)?,
            answers: req(answers)?,
            seed_lo: req(seed_lo)?,
            seed_hi: req(seed_hi)?,
        })
    }

    pub struct RefitPolicyInput {
        pub observations: Vec<OfferObservation>,
        pub policy_version: String,
        pub existing_snapshot_count: usize,
        pub now_ms: i64,
        pub bandit_net_contribution_cents: f64,
        pub random_net_contribution_cents: f64,
        pub arm_counts: Option<[usize; 2]>,
        pub holdout_discount_counts: Option<[usize; 3]>,
        pub current_policy: Option<BanditPolicy>,
    }

    #[inline(never)]
    pub fn parse_refit_policy(payload: &str) -> ScanResult<RefitPolicyInput> {
        let mut c = Cursor::new(payload);
        let (
            mut observations,
            mut policy_version,
            mut existing_snapshot_count,
            mut now_ms,
            mut bandit_net_contribution_cents,
            mut random_net_contribution_cents,
            mut arm_counts,
            mut holdout_discount_counts,
            mut current_policy,
        ) = (None, None, None, None, None, None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "observations" => {
                        observations = Some(parse_array(&mut c, parse_raw_observation)?)
                    }
                    "policy_version" => policy_version = Some(c.read_string()?),
                    "existing_snapshot_count" => existing_snapshot_count = Some(c.read_usize()?),
                    "now_ms" => now_ms = Some(c.read_i64()?),
                    "bandit_net_contribution_cents" => {
                        bandit_net_contribution_cents = Some(c.read_f64()?)
                    }
                    "random_net_contribution_cents" => {
                        random_net_contribution_cents = Some(c.read_f64()?)
                    }
                    "arm_counts" => {
                        if !c.consume_null() {
                            let mut arr = [0_usize; 2];
                            c.read_usize_slice(&mut arr)?;
                            arm_counts = Some(arr);
                        }
                    }
                    "holdout_discount_counts" => {
                        if !c.consume_null() {
                            let mut arr = [0_usize; 3];
                            c.read_usize_slice(&mut arr)?;
                            holdout_discount_counts = Some(arr);
                        }
                    }
                    "current_policy" => {
                        if !c.consume_null() {
                            current_policy = Some(parse_bandit_policy(&mut c)?);
                        }
                    }
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok(RefitPolicyInput {
            observations: req(observations)?,
            policy_version: req(policy_version)?,
            existing_snapshot_count: req(existing_snapshot_count)?,
            now_ms: req(now_ms)?,
            bandit_net_contribution_cents: req(bandit_net_contribution_cents)?,
            random_net_contribution_cents: req(random_net_contribution_cents)?,
            arm_counts,
            holdout_discount_counts,
            current_policy,
        })
    }

    pub struct BuildRealReportInput {
        pub now_ms: i64,
        pub visits: Vec<RecordVisit>,
        pub exposures: Vec<RecordExposure>,
        pub offers: Vec<RecordOffer>,
        pub orders: Vec<RecordOrder>,
        pub events: Vec<RecordEvent>,
        pub policy_history: Vec<PolicyPoint>,
        pub onboarding: OnboardingSignals,
    }

    #[inline(never)]
    pub fn parse_build_real_report(payload: &str) -> ScanResult<BuildRealReportInput> {
        let mut c = Cursor::new(payload);
        let (
            mut now_ms,
            mut visits,
            mut exposures,
            mut offers,
            mut orders,
            mut events,
            mut policy_history,
            mut onboarding,
        ) = (None, None, None, None, None, None, None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "now_ms" => now_ms = Some(c.read_i64()?),
                    "visits" => visits = Some(parse_array(&mut c, parse_real_visit)?),
                    "exposures" => exposures = Some(parse_array(&mut c, parse_real_exposure)?),
                    "offers" => offers = Some(parse_array(&mut c, parse_real_offer)?),
                    "orders" => orders = Some(parse_array(&mut c, parse_real_order)?),
                    "events" => events = Some(parse_array(&mut c, parse_real_event)?),
                    "policy_history" => {
                        policy_history = Some(parse_array(&mut c, parse_policy_point)?)
                    }
                    "onboarding" => onboarding = Some(parse_onboarding_signals(&mut c)?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok(BuildRealReportInput {
            now_ms: req(now_ms)?,
            visits: req(visits)?,
            exposures: req(exposures)?,
            offers: req(offers)?,
            orders: req(orders)?,
            events: req(events)?,
            policy_history: req(policy_history)?,
            onboarding: req(onboarding)?,
        })
    }

    #[inline(never)]
    pub fn parse_synthetic_report(payload: &str) -> ScanResult<(i64, u32)> {
        let mut c = Cursor::new(payload);
        let (mut now_ms, mut extra_batches) = (None, 0_u32);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "now_ms" => now_ms = Some(c.read_i64()?),
                    "extra_batches" => extra_batches = c.read_u32()?,
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok((req(now_ms)?, extra_batches))
    }

    #[inline(never)]
    pub fn parse_synthetic_visitors(payload: &str) -> ScanResult<(i64, u32, String, bool)> {
        let mut c = Cursor::new(payload);
        let (mut now_ms, mut extra_batches, mut query, mut all) =
            (None, 0_u32, String::new(), false);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "now_ms" => now_ms = Some(c.read_i64()?),
                    "extra_batches" => extra_batches = c.read_u32()?,
                    "query" => query = c.read_string()?,
                    "all" => all = c.read_bool()?,
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok((req(now_ms)?, extra_batches, query, all))
    }

    #[inline(never)]
    pub fn parse_synthetic_xray(payload: &str) -> ScanResult<(i64, u32, String)> {
        let mut c = Cursor::new(payload);
        let (mut now_ms, mut extra_batches, mut email) = (None, 0_u32, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "now_ms" => now_ms = Some(c.read_i64()?),
                    "extra_batches" => extra_batches = c.read_u32()?,
                    "email" => email = Some(c.read_string()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok((req(now_ms)?, extra_batches, req(email)?))
    }

    #[inline(never)]
    pub fn parse_seed_payload(payload: &str) -> ScanResult<(u32, u32)> {
        let mut c = Cursor::new(payload);
        let (mut seed_lo, mut seed_hi) = (None, None);
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "seed_lo" => seed_lo = Some(c.read_u32()?),
                    "seed_hi" => seed_hi = Some(c.read_u32()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        Ok((req(seed_lo)?, req(seed_hi)?))
    }

    #[inline(never)]
    pub fn parse_email_payload(payload: &str) -> ScanResult<String> {
        let mut c = Cursor::new(payload);
        let mut email = None;
        if c.begin_object()? {
            let mut first = true;
            while let Some(k) = c.next_key(&mut first)? {
                match k.as_ref() {
                    "email" => email = Some(c.read_string()?),
                    _ => c.skip_value()?,
                }
            }
        }
        c.finish()?;
        req(email)
    }
}

enum DispatchOut {
    Owned(String),
    Static(&'static str),
    Boxed(Box<[u8]>),
}

impl From<String> for DispatchOut {
    fn from(s: String) -> Self {
        Self::Owned(s)
    }
}

#[derive(Serialize)]
struct OkEnvelope<'a, T: Serialize> {
    ok: bool,
    data: &'a T,
}

const DIAGNOSTICS_JSON: &str = "{\"ok\":true,\"data\":{\"engine_version\":\"orient-causal-v2\",\"capabilities\":[\"laplace_ts\",\"hierarchical_eb\",\"cadr_ope\",\"msprt_srm\",\"multi_axis_heavy_ranker\",\"voi_onboarding\",\"media_intelligence\"],\"excluded_pricing_steps\":[0,1,3],\"commercial_pricing_steps\":[2,4,5,6]}}";

#[inline(never)]
fn push_u64_dec(out: &mut String, mut v: u64) {
    let mut buf = [0_u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (v % 10) as u8;
        v /= 10;
        if v == 0 {
            break;
        }
    }
    if let Ok(s) = std::str::from_utf8(&buf[i..]) {
        out.push_str(s);
    }
}

#[inline(never)]
fn push_i64_dec(out: &mut String, v: i64) {
    if v < 0 {
        out.push('-');
    }
    push_u64_dec(out, v.unsigned_abs());
}

#[inline(never)]
fn push_json_str(out: &mut String, s: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => {
                let b = c as u8;
                out.push_str("\\u00");
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0xf) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[inline(never)]
fn ok_json<T: Serialize>(data: &T) -> String {
    serde_json::to_string(&OkEnvelope { ok: true, data })
        .unwrap_or_else(|_| err_json(500, "Serialization error."))
}

#[inline(never)]
fn err_json(status: u16, msg: &str) -> String {
    let mut out = String::with_capacity(32 + msg.len());
    out.push_str("{\"ok\":false,\"status\":");
    push_u64_dec(&mut out, u64::from(status));
    out.push_str(",\"error\":");
    push_json_str(&mut out, msg);
    out.push('}');
    out
}

#[inline(never)]
fn op_constants() -> String {
    let mut out = String::with_capacity(160);
    out.push_str("{\"ok\":true,\"data\":{\"quiz_version\":");
    push_json_str(&mut out, QUIZ_VERSION);
    out.push_str(",\"total_steps\":");
    push_u64_dec(&mut out, TOTAL_QUIZ_STEPS as u64);
    out.push_str(",\"list_price_cents\":");
    push_i64_dec(&mut out, TEST_PRICE_CENTS);
    out.push_str(",\"cogs_cents\":");
    push_i64_dec(&mut out, ESTIMATED_COGS_CENTS);
    out.push_str(",\"discount_tiers_cents\":[");
    for (i, &t) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_i64_dec(&mut out, t);
    }
    out.push_str("]}}");
    out
}

thread_local! {
    static QUIZ_SCHEMA_JSON: RefCell<Option<String>> = const { RefCell::new(None) };
}

#[inline(never)]
fn op_quiz_schema_boxed() -> DispatchOut {
    QUIZ_SCHEMA_JSON.with(|cell| {
        let mut guard = cell.borrow_mut();
        if let Some(cached) = guard.as_ref() {
            return DispatchOut::Boxed(cached.as_bytes().to_vec().into_boxed_slice());
        }
        let serialized = ok_json(&quiz_schema());
        let boxed = serialized.as_bytes().to_vec().into_boxed_slice();
        *guard = Some(serialized);
        DispatchOut::Boxed(boxed)
    })
}

fn parse_envelope(raw: &str) -> json_scan::ScanResult<(Cow<'_, str>, &str)> {
    let mut c = json_scan::Cursor::new(raw);
    let mut op: Option<Cow<'_, str>> = None;
    let mut payload: Option<&str> = None;
    if c.begin_object()? {
        let mut first = true;
        while let Some(k) = c.next_key(&mut first)? {
            match k.as_ref() {
                "op" => op = Some(c.read_str_cow()?),
                "payload" => {
                    if !c.consume_null() {
                        payload = Some(c.read_raw_slice()?);
                    }
                }
                _ => c.skip_value()?,
            }
        }
    }
    c.finish()?;
    Ok((op.ok_or("missing field `op`")?, payload.unwrap_or("{}")))
}

fn dispatch_inner(raw: &str) -> DispatchOut {
    let (op, payload) = match parse_envelope(raw) {
        Ok(v) => v,
        Err(e) => return err_json(400, e).into(),
    };
    match op.as_ref() {
        "constants" => op_constants().into(),
        "diagnostics" => DispatchOut::Static(DIAGNOSTICS_JSON),
        "quiz_schema" => op_quiz_schema_boxed(),
        "validate_answer" => op_validate_answer(payload).into(),
        "deterministic_brief" => op_deterministic_brief(payload).into(),
        "check_safe_brief" => op_check_safe_brief(payload),
        "policy_prior" => op_policy_prior(payload).into(),
        "assign_discount" => op_assign_discount(payload).into(),
        "refit_policy" => op_refit_policy(payload).into(),
        "build_real_report" => op_build_real_report(payload).into(),
        "synthetic_report" => op_synthetic_report_boxed(payload),
        "synthetic_visitors" => op_synthetic_visitors(payload).into(),
        "synthetic_xray" => op_synthetic_xray(payload).into(),
        "generate_code" => op_generate_code(payload).into(),
        "canonical_email" => op_canonical_email(payload).into(),
        _ => err_json(400, "Unknown WASM op.").into(),
    }
}

fn dispatch_boxed(raw: &str) -> Box<[u8]> {
    match dispatch_inner(raw) {
        DispatchOut::Owned(s) => s.into_bytes().into_boxed_slice(),
        DispatchOut::Static(s) => s.as_bytes().to_vec().into_boxed_slice(),
        DispatchOut::Boxed(b) => b,
    }
}

pub fn dispatch_json(raw: &str) -> String {
    match dispatch_inner(raw) {
        DispatchOut::Owned(s) => s,
        DispatchOut::Static(s) => s.to_string(),
        DispatchOut::Boxed(b) => String::from_utf8(b.into_vec()).unwrap_or_default(),
    }
}

#[derive(Serialize)]
struct ValidateAnswerOutput {
    answers: BTreeMap<usize, usize>,
    step_index: usize,
    question_key: String,
    branch_key: String,
    answer_index: usize,
    answered_count: usize,
    total_steps: usize,
    completed: bool,
    branch_changed: bool,
    pruned_q2_key: Option<String>,
    bypassed_q2_keys: Vec<String>,
    next_question: Option<QuizQuestion>,
}

#[inline(never)]
fn op_validate_answer(payload: &str) -> String {
    let input = match de_input::parse_validate_answer(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let mut answers = input.current_answers;
    let step_index = input.step_index;
    let answer_index = input.answer_index;
    if step_index >= TOTAL_QUIZ_STEPS {
        return err_json(400, "step_index out of range (must be 0..=6).");
    }
    if step_index == 1 && !answers.contains_key(&0) {
        return err_json(400, "Question 1 must be answered before Question 2.");
    }
    let prev_branch = answers.get(&0).map(|&q1| branch_key_for_q1(q1).to_string());
    let q1_for_lookup = if step_index == 0 {
        Some(answer_index)
    } else {
        answers.get(&0).copied()
    };
    let Some(question) = question_for_step(step_index, q1_for_lookup) else {
        return err_json(400, "Invalid quiz step.");
    };
    if answer_index >= question.options.len() {
        return err_json(400, "answer_index out of bounds for this question.");
    }

    answers.insert(step_index, answer_index);

    let mut branch_changed = false;
    let mut pruned_q2_key = None;
    let mut bypassed_q2_keys = Vec::new();
    let new_branch = answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1).to_string())
        .unwrap_or_else(|| "heat_trap".to_string());

    if step_index == 0 {
        if let Some(ref old_b) = prev_branch {
            if old_b != &new_branch {
                branch_changed = true;
                answers.remove(&1);
                pruned_q2_key = Some(q2_for_branch(old_b).key);
            }
        }
        for b in all_branch_keys() {
            if b != new_branch {
                bypassed_q2_keys.push(q2_for_branch(b).key);
            }
        }
    }

    let answered_count = answers.len();
    let completed = (0..TOTAL_QUIZ_STEPS).all(|s| answers.contains_key(&s));
    let next_step = (0..TOTAL_QUIZ_STEPS).find(|s| !answers.contains_key(s));
    let next_question = next_step.and_then(|s| question_for_step(s, answers.get(&0).copied()));

    ok_json(&ValidateAnswerOutput {
        answers,
        step_index,
        question_key: question.key,
        branch_key: new_branch,
        answer_index,
        answered_count,
        total_steps: TOTAL_QUIZ_STEPS,
        completed,
        branch_changed,
        pruned_q2_key,
        bypassed_q2_keys,
        next_question,
    })
}

#[derive(Serialize)]
struct DeterministicBriefOutput<'a> {
    branch_key: &'a str,
    brief: SleepBrief,
}

#[inline(never)]
fn op_deterministic_brief(payload: &str) -> String {
    let answers = match de_input::parse_answers_payload(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let branch_key = answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1))
        .unwrap_or("heat_trap");
    let brief = deterministic_sleep_brief(&answers);
    ok_json(&DeterministicBriefOutput { branch_key, brief })
}

#[inline(never)]
fn op_check_safe_brief(payload: &str) -> DispatchOut {
    let brief = match de_input::parse_brief_payload(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e).into(),
    };
    if is_safe_brief(&brief) {
        DispatchOut::Static("{\"ok\":true,\"data\":{\"safe\":true}}")
    } else {
        DispatchOut::Static("{\"ok\":true,\"data\":{\"safe\":false}}")
    }
}

#[inline(never)]
fn op_policy_prior(payload: &str) -> String {
    let version = match de_input::parse_version_payload(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let policy = BanditPolicy::default_prior(&version);
    ok_json(&policy)
}

#[inline(never)]
fn op_assign_discount(payload: &str) -> String {
    let input = match de_input::parse_assign_discount(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let seed = ((input.seed_hi as u64) << 32) | (input.seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let decision: AssignmentDecision =
        assign_discount_with_answers(&mut rng, &input.policy, &input.answers);
    if !is_valid_discount_tier(decision.discount_cents) {
        return err_json(500, "Discount policy violated pricing floor invariant.");
    }
    ok_json(&decision)
}

#[derive(Serialize)]
struct RefitPolicyOutput {
    policy: BanditPolicy,
    snapshot: PolicyPoint,
    promoted: bool,
    srm_blocked: bool,
    srm_reason: String,
    arm_srm: SrmCheck,
    holdout_srm: SrmCheck,
    sequential_srm_e_value: f64,
    sequential_srm_always_valid_p: f64,
    sequential_srm_alert: bool,
    pricing_mode: &'static str,
}

#[inline(never)]
fn op_refit_policy(payload: &str) -> String {
    let input = match de_input::parse_refit_policy(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let arm_counts = input.arm_counts.unwrap_or([0, 0]);
    let holdout_counts = input.holdout_discount_counts.unwrap_or([0, 0, 0]);
    let gate = orion_stats::SrmPromotionGate::evaluate(
        &arm_counts,
        &[RANDOM_HOLDOUT_PROB, 1.0 - RANDOM_HOLDOUT_PROB],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        orion_stats::PROMOTION_MIN_N,
    );
    let arm_seq = sequential_srm_evalue(&arm_counts, &[0.3, 0.7], 20.0);
    let holdout_seq = sequential_srm_evalue(&holdout_counts, &[1.0, 1.0, 1.0], 20.0);
    let sequential_srm_e_value = arm_seq.e_value.max(holdout_seq.e_value);
    let sequential_srm_always_valid_p = arm_seq.always_valid_p.min(holdout_seq.always_valid_p);

    let arm_n: usize = arm_counts.iter().sum();
    let holdout_n: usize = holdout_counts.iter().sum();
    let seq_arm_blocked = arm_n >= orion_stats::PROMOTION_MIN_N && arm_seq.alert;
    let seq_holdout_blocked = arm_n >= orion_stats::PROMOTION_MIN_N
        && holdout_n >= orion_stats::SRM_MIN_N
        && holdout_seq.alert;
    let seq_blocked = seq_arm_blocked || seq_holdout_blocked;

    let mature_observations = input.observations.len();
    let srm_blocked = !gate.allowed || seq_blocked;
    let srm_reason = if !gate.allowed {
        gate.reason
    } else if seq_arm_blocked {
        format!(
            "Blocked promotion: sequential arm split SRM alerted (e={:.2}, p_av={:.4}).",
            arm_seq.e_value, arm_seq.always_valid_p
        )
    } else if seq_holdout_blocked {
        format!(
            "Blocked promotion: sequential holdout split SRM alerted (e={:.2}, p_av={:.4}).",
            holdout_seq.e_value, holdout_seq.always_valid_p
        )
    } else {
        gate.reason
    };
    let policy = if srm_blocked {
        input
            .current_policy
            .unwrap_or_else(|| BanditPolicy::default_prior("v1-srm-frozen"))
    } else if input.observations.is_empty() {
        BanditPolicy::default_prior(&input.policy_version)
    } else {
        refit_from_observations(&input.observations, &input.policy_version)
    };
    let pricing_mode = policy.pricing_mode();
    let allocs = policy_allocation_summary(&policy);
    let denom = allocs.len().max(1) as f64;
    let mut s300 = 0.0;
    let mut s600 = 0.0;
    let mut s1000 = 0.0;
    let mut segment_winners = BTreeMap::new();
    for a in &allocs {
        s300 += *a.arm_win_probabilities.get(&300).unwrap_or(&0.0);
        s600 += *a.arm_win_probabilities.get(&600).unwrap_or(&0.0);
        s1000 += *a.arm_win_probabilities.get(&1000).unwrap_or(&0.0);
        segment_winners.insert(a.segment.as_str().to_string(), a.winning_discount_cents);
    }
    let snapshot = PolicyPoint {
        policy_version: policy.policy_version.clone(),
        day_index: input.existing_snapshot_count + 1,
        timestamp_ms: input.now_ms,
        mature_observations,
        share_300: s300 / denom,
        share_600: s600 / denom,
        share_1000: s1000 / denom,
        bandit_net_contribution_cents: input.bandit_net_contribution_cents,
        random_net_contribution_cents: input.random_net_contribution_cents,
        segment_winners,
    };
    ok_json(&RefitPolicyOutput {
        policy,
        snapshot,
        promoted: !srm_blocked,
        srm_blocked,
        srm_reason,
        arm_srm: gate.arm_srm,
        holdout_srm: gate.holdout_srm,
        sequential_srm_e_value,
        sequential_srm_always_valid_p,
        sequential_srm_alert: seq_blocked,
        pricing_mode,
    })
}

fn apply_onboarding_voi(report: &mut TeamReport, onboarding: &OnboardingReport) {
    let mut best: Option<(&str, f64)> = None;
    for q in &onboarding.question_value {
        if let Some(voi) = q.voi_cents_per_min {
            if voi.is_finite() && voi > 0.0 && best.is_none_or(|(_, b)| voi > b) {
                best = Some((q.question.question_key.as_str(), voi));
            }
        }
    }
    if let Some((key, voi)) = best {
        report.intelligence.top_voi_question_key = Some(key.to_string());
        report.intelligence.top_voi_cents_per_min = voi;
    }
}

/// The team report plus its `onboarding` section, serialized as one object.
#[derive(Serialize)]
struct FullReport {
    #[serde(flatten)]
    report: TeamReport,
    onboarding: OnboardingReport,
}

#[inline(never)]
fn op_build_real_report(payload: &str) -> String {
    let input = match de_input::parse_build_real_report(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    if input.visits.iter().any(|v| v.is_synthetic)
        || input.exposures.iter().any(|e| e.is_synthetic)
        || input.offers.iter().any(|o| o.is_synthetic)
        || input.orders.iter().any(|o| o.is_synthetic)
        || input.events.iter().any(|e| e.is_synthetic)
    {
        return err_json(400, "Synthetic records in real report input.");
    }
    let onboarding = compute_onboarding(&OnboardingInput {
        now_ms: input.now_ms,
        visits: &input.visits,
        exposures: &input.exposures,
        offers: &input.offers,
        orders: &input.orders,
        events: &input.events,
        answer_changes: &input.onboarding.answer_changes,
        checkout_starts: &input.onboarding.checkout_starts,
        repeat_attempt_ids: &input.onboarding.repeat_attempt_ids,
        landing: LandingSource::Counter(input.onboarding.landing.as_ref()),
    });
    let mut report: TeamReport = orion_stats::analysis::compute_team_report_with_landing(
        "real",
        input.now_ms,
        &input.visits,
        &input.exposures,
        &input.offers,
        &input.orders,
        &input.events,
        &input.policy_history,
        Some(&onboarding.landing),
    );
    apply_onboarding_voi(&mut report, &onboarding);
    ok_json(&FullReport { report, onboarding })
}

fn cmp_ascii_lower(a: &str, b: &str) -> std::cmp::Ordering {
    a.bytes()
        .map(|c| c.to_ascii_lowercase())
        .cmp(b.bytes().map(|c| c.to_ascii_lowercase()))
}

struct SyntheticSearchIndex {
    visit_order_by_id: Vec<u32>,
    order_order_by_offer: Vec<u32>,
    offer_order_by_email: Vec<u32>,
    offer_idxs_by_offered_at_desc: Vec<u32>,
}

impl SyntheticSearchIndex {
    fn find_visit<'a>(&self, ds: &'a SyntheticDataset, visit_id: &str) -> Option<&'a RecordVisit> {
        let pos = self.visit_order_by_id.partition_point(|&idx| {
            ds.visits
                .get(idx as usize)
                .is_some_and(|v| v.visit_id.as_str() < visit_id)
        });
        self.visit_order_by_id
            .get(pos)
            .and_then(|&idx| ds.visits.get(idx as usize))
            .filter(|v| v.visit_id == visit_id)
    }

    fn find_order<'a>(&self, ds: &'a SyntheticDataset, offer_id: &str) -> Option<&'a RecordOrder> {
        let pos = self.order_order_by_offer.partition_point(|&idx| {
            ds.orders
                .get(idx as usize)
                .is_some_and(|o| o.offer_id.as_str() < offer_id)
        });
        self.order_order_by_offer
            .get(pos)
            .and_then(|&idx| ds.orders.get(idx as usize))
            .filter(|o| o.offer_id == offer_id)
    }

    fn find_offer_by_email<'a>(
        &self,
        ds: &'a SyntheticDataset,
        target_lower: &str,
    ) -> Option<&'a RecordOffer> {
        let pos = self.offer_order_by_email.partition_point(|&idx| {
            ds.offers
                .get(idx as usize)
                .is_some_and(|o| cmp_ascii_lower(&o.email, target_lower).is_lt())
        });
        self.offer_order_by_email
            .get(pos)
            .and_then(|&idx| ds.offers.get(idx as usize))
            .filter(|o| o.email.eq_ignore_ascii_case(target_lower))
    }
}

struct SyntheticXRayIndex {
    exposure_order_by_attempt_step: Vec<u32>,
    event_order_by_person: Vec<u32>,
    event_order_by_visit: Vec<u32>,
}

impl SyntheticXRayIndex {
    fn attempt_exposures<'a>(
        &self,
        ds: &'a SyntheticDataset,
        attempt_id: &str,
    ) -> Vec<&'a RecordExposure> {
        let start = self.exposure_order_by_attempt_step.partition_point(|&idx| {
            ds.exposures
                .get(idx as usize)
                .is_some_and(|e| e.attempt_id.as_str() < attempt_id)
        });
        let mut out = Vec::with_capacity(TOTAL_QUIZ_STEPS);
        for &idx in self
            .exposure_order_by_attempt_step
            .get(start..)
            .unwrap_or(&[])
        {
            let Some(e) = ds.exposures.get(idx as usize) else {
                break;
            };
            if e.attempt_id != attempt_id {
                break;
            }
            out.push(e);
        }
        out
    }

    fn push_events_for_person(&self, ds: &SyntheticDataset, person_id: &str, out: &mut Vec<u32>) {
        let start = self.event_order_by_person.partition_point(|&idx| {
            ds.events
                .get(idx as usize)
                .and_then(|e| e.person_id.as_deref())
                .unwrap_or("")
                < person_id
        });
        for &idx in self.event_order_by_person.get(start..).unwrap_or(&[]) {
            let Some(pid) = ds
                .events
                .get(idx as usize)
                .and_then(|e| e.person_id.as_deref())
            else {
                break;
            };
            if pid != person_id {
                break;
            }
            out.push(idx);
        }
    }

    fn push_events_for_visit(&self, ds: &SyntheticDataset, visit_id: &str, out: &mut Vec<u32>) {
        let start = self.event_order_by_visit.partition_point(|&idx| {
            ds.events
                .get(idx as usize)
                .and_then(|e| e.visit_id.as_deref())
                .unwrap_or("")
                < visit_id
        });
        for &idx in self.event_order_by_visit.get(start..).unwrap_or(&[]) {
            let Some(vid) = ds
                .events
                .get(idx as usize)
                .and_then(|e| e.visit_id.as_deref())
            else {
                break;
            };
            if vid != visit_id {
                break;
            }
            out.push(idx);
        }
    }
}

struct SyntheticCacheEntry {
    now_ms: i64,
    extra_batches: u32,
    dataset: SyntheticDataset,
    report_json: Option<String>,
    search_index: Option<SyntheticSearchIndex>,
    xray_index: Option<SyntheticXRayIndex>,
}

impl SyntheticCacheEntry {
    fn ensure_search_index(&mut self) {
        if self.search_index.is_some() {
            return;
        }
        let ds = &self.dataset;
        let mut visit_order_by_id: Vec<u32> = (0..ds.visits.len())
            .filter_map(|i| u32::try_from(i).ok())
            .collect();
        visit_order_by_id.sort_by(|&a, &b| {
            let va = ds
                .visits
                .get(a as usize)
                .map_or("", |v| v.visit_id.as_str());
            let vb = ds
                .visits
                .get(b as usize)
                .map_or("", |v| v.visit_id.as_str());
            va.cmp(vb).then_with(|| a.cmp(&b))
        });

        let mut order_order_by_offer: Vec<u32> = (0..ds.orders.len())
            .filter_map(|i| u32::try_from(i).ok())
            .collect();
        order_order_by_offer.sort_by(|&a, &b| {
            let oa = ds
                .orders
                .get(a as usize)
                .map_or("", |o| o.offer_id.as_str());
            let ob = ds
                .orders
                .get(b as usize)
                .map_or("", |o| o.offer_id.as_str());
            oa.cmp(ob).then_with(|| a.cmp(&b))
        });

        let mut offer_order_by_email: Vec<u32> = (0..ds.offers.len())
            .filter_map(|i| u32::try_from(i).ok())
            .collect();
        let mut offer_idxs_by_offered_at_desc = offer_order_by_email.clone();
        offer_order_by_email.sort_by(|&a, &b| {
            let ea = ds.offers.get(a as usize).map_or("", |o| o.email.as_str());
            let eb = ds.offers.get(b as usize).map_or("", |o| o.email.as_str());
            cmp_ascii_lower(ea, eb).then_with(|| a.cmp(&b))
        });
        stable_sort(&mut offer_idxs_by_offered_at_desc, &|&a, &b| {
            let oa = ds.offers.get(a as usize).map_or(i64::MIN, |o| o.offered_at);
            let ob = ds.offers.get(b as usize).map_or(i64::MIN, |o| o.offered_at);
            ob.cmp(&oa)
        });
        self.search_index = Some(SyntheticSearchIndex {
            visit_order_by_id,
            order_order_by_offer,
            offer_order_by_email,
            offer_idxs_by_offered_at_desc,
        });
    }

    fn ensure_xray_index(&mut self) {
        if self.xray_index.is_some() {
            return;
        }
        let ds = &self.dataset;
        let mut exposure_order_by_attempt_step: Vec<u32> = (0..ds.exposures.len())
            .filter_map(|i| u32::try_from(i).ok())
            .collect();
        exposure_order_by_attempt_step.sort_by(|&a, &b| {
            match (ds.exposures.get(a as usize), ds.exposures.get(b as usize)) {
                (Some(ea), Some(eb)) => ea
                    .attempt_id
                    .cmp(&eb.attempt_id)
                    .then_with(|| ea.step_index.cmp(&eb.step_index))
                    .then_with(|| a.cmp(&b)),
                _ => a.cmp(&b),
            }
        });

        let mut event_order_by_person: Vec<u32> = Vec::with_capacity(ds.events.len());
        let mut event_order_by_visit: Vec<u32> = Vec::with_capacity(ds.events.len());
        for (idx, event) in ds.events.iter().enumerate() {
            let Ok(idx_u32) = u32::try_from(idx) else {
                continue;
            };
            if event.person_id.is_some() {
                event_order_by_person.push(idx_u32);
            }
            if event.visit_id.is_some() {
                event_order_by_visit.push(idx_u32);
            }
        }
        event_order_by_person.sort_by(|&a, &b| {
            let pa = ds
                .events
                .get(a as usize)
                .and_then(|e| e.person_id.as_deref())
                .unwrap_or("");
            let pb = ds
                .events
                .get(b as usize)
                .and_then(|e| e.person_id.as_deref())
                .unwrap_or("");
            pa.cmp(pb).then_with(|| a.cmp(&b))
        });
        event_order_by_visit.sort_by(|&a, &b| {
            let va = ds
                .events
                .get(a as usize)
                .and_then(|e| e.visit_id.as_deref())
                .unwrap_or("");
            let vb = ds
                .events
                .get(b as usize)
                .and_then(|e| e.visit_id.as_deref())
                .unwrap_or("");
            va.cmp(vb).then_with(|| a.cmp(&b))
        });

        self.xray_index = Some(SyntheticXRayIndex {
            exposure_order_by_attempt_step,
            event_order_by_person,
            event_order_by_visit,
        });
    }
}

thread_local! {
    static SYNTHETIC_DS_CACHE: RefCell<Option<SyntheticCacheEntry>> = const { RefCell::new(None) };
}

fn with_synthetic_cache<T>(
    now_ms: i64,
    extra_batches: u32,
    f: impl FnOnce(&mut SyntheticCacheEntry) -> T,
) -> T {
    let clamped = extra_batches.min(MAX_SYNTHETIC_EXTRA_BATCHES);
    SYNTHETIC_DS_CACHE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let needs_rebuild = match guard.as_ref() {
            Some(entry) => entry.now_ms != now_ms || clamped != entry.extra_batches,
            None => true,
        };
        if needs_rebuild {
            *guard = None;
        }
        let entry = guard.get_or_insert_with(|| {
            let ds = generate_synthetic_dataset_with_batches(
                now_ms,
                SYNTHETIC_INITIAL_VISITORS,
                SYNTHETIC_SEED,
                &vec![500; clamped as usize],
            );
            SyntheticCacheEntry {
                now_ms,
                extra_batches: clamped,
                dataset: ds,
                report_json: None,
                search_index: None,
                xray_index: None,
            }
        });
        f(entry)
    })
}

#[cfg(test)]
fn with_synthetic_dataset<T>(
    now_ms: i64,
    extra_batches: u32,
    f: impl FnOnce(&SyntheticDataset) -> T,
) -> T {
    with_synthetic_cache(now_ms, extra_batches, |entry| f(&entry.dataset))
}

#[inline(never)]
fn op_synthetic_report_boxed(payload: &str) -> DispatchOut {
    let (now_ms, extra_batches) = match de_input::parse_synthetic_report(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e).into(),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        if let Some(cached) = entry.report_json.as_ref() {
            return DispatchOut::Boxed(cached.as_bytes().to_vec().into_boxed_slice());
        }
        let ds = &entry.dataset;
        let mut report = orion_stats::analysis::compute_team_report_with_policy(
            "synthetic",
            now_ms,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
            None,
            None,
        );
        let onboarding = compute_onboarding(&OnboardingInput {
            now_ms,
            visits: &ds.visits,
            exposures: &ds.exposures,
            offers: &ds.offers,
            orders: &ds.orders,
            events: &ds.events,
            answer_changes: &simulate_answer_changes(&ds.exposures),
            checkout_starts: &[],
            repeat_attempt_ids: &[],
            landing: LandingSource::Visits,
        });
        apply_onboarding_voi(&mut report, &onboarding);
        let serialized = ok_json(&FullReport { report, onboarding });
        let boxed = serialized.as_bytes().to_vec().into_boxed_slice();
        entry.report_json = Some(serialized);
        DispatchOut::Boxed(boxed)
    })
}

#[derive(Serialize)]
struct VisitorSearchMatch<'a> {
    email: &'a str,
    person_id: &'a str,
    offer_code: &'a str,
    discount_cents: i64,
    arm: &'a str,
    purchased: bool,
    unsubscribed: bool,
    offered_at: i64,
    source: &'a str,
    campaign: &'a str,
    ad_id: &'a str,
    is_synthetic: bool,
}

#[derive(Serialize)]
struct SyntheticVisitorsOutput<'a> {
    scope: &'static str,
    total: usize,
    matches: Vec<VisitorSearchMatch<'a>>,
}

const MAX_SYNTHETIC_VISITOR_MATCHES: usize = 50;

fn contains_ascii_case_insensitive(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

fn build_visitor_match<'a>(
    ds: &'a SyntheticDataset,
    search_idx: &SyntheticSearchIndex,
    o: &'a RecordOffer,
) -> VisitorSearchMatch<'a> {
    let v = search_idx.find_visit(ds, o.visit_id.as_str());
    VisitorSearchMatch {
        email: o.email.as_str(),
        person_id: o.person_id.as_str(),
        offer_code: o.offer_code.as_str(),
        discount_cents: o.discount_cents,
        arm: o.arm.as_str(),
        purchased: search_idx.find_order(ds, o.offer_id.as_str()).is_some(),
        unsubscribed: o.unsubscribed,
        offered_at: o.offered_at,
        source: v.and_then(|x| x.utm_source.as_deref()).unwrap_or("direct"),
        campaign: v.and_then(|x| x.utm_campaign.as_deref()).unwrap_or(""),
        ad_id: v.and_then(|x| x.ad_id.as_deref()).unwrap_or(""),
        is_synthetic: true,
    }
}

#[inline(never)]
fn op_synthetic_visitors(payload: &str) -> String {
    let (now_ms, extra_batches, query, all) = match de_input::parse_synthetic_visitors(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        entry.ensure_search_index();
        let ds = &entry.dataset;
        let Some(search_idx) = entry.search_index.as_ref() else {
            return err_json(500, "Synthetic search index unavailable.");
        };
        let q = query.trim().to_ascii_lowercase();
        let mut total = 0_usize;
        let cap = if all {
            ds.offers.len()
        } else {
            MAX_SYNTHETIC_VISITOR_MATCHES
        };
        let mut matches: Vec<VisitorSearchMatch<'_>> = Vec::with_capacity(cap);

        if q.is_empty() && !all {
            total = search_idx.offer_idxs_by_offered_at_desc.len();
            for &idx in search_idx
                .offer_idxs_by_offered_at_desc
                .iter()
                .take(MAX_SYNTHETIC_VISITOR_MATCHES)
            {
                if let Some(o) = ds.offers.get(idx as usize) {
                    matches.push(build_visitor_match(ds, search_idx, o));
                }
            }
        } else {
            for &idx in &search_idx.offer_idxs_by_offered_at_desc {
                let Some(o) = ds.offers.get(idx as usize) else {
                    continue;
                };
                if !q.is_empty() {
                    let src = search_idx
                        .find_visit(ds, o.visit_id.as_str())
                        .and_then(|v| v.utm_source.as_deref())
                        .unwrap_or("direct");
                    if !contains_ascii_case_insensitive(&o.email, &q)
                        && !contains_ascii_case_insensitive(&o.offer_code, &q)
                        && !contains_ascii_case_insensitive(src, &q)
                    {
                        continue;
                    }
                }
                total += 1;
                if all || matches.len() < MAX_SYNTHETIC_VISITOR_MATCHES {
                    matches.push(build_visitor_match(ds, search_idx, o));
                }
            }
        }

        ok_json(&SyntheticVisitorsOutput {
            scope: "synthetic",
            total,
            matches,
        })
    })
}

#[derive(Serialize)]
struct SyntheticEventDetail {
    synthetic: bool,
}

#[derive(Serialize)]
struct XRayEvent<'a> {
    id: &'a str,
    event_type: &'a str,
    detail: SyntheticEventDetail,
    occurred_at: i64,
}

#[derive(Serialize)]
struct XRayExposure<'a> {
    step_index: usize,
    question_key: &'a str,
    branch_key: &'a str,
    answer_index: Option<usize>,
    latency_ms: Option<i64>,
}

#[derive(Serialize)]
struct XRayEmailJob {
    id: String,
    job_type: &'static str,
    status: &'static str,
    provider_message_id: String,
    last_error: Option<&'static str>,
    created_at: i64,
    sent_at: i64,
    delivered_at: i64,
    opened_at: Option<i64>,
    clicked_at: Option<i64>,
}

#[derive(Serialize)]
struct XRayAttribution<'a> {
    utm_source: &'a str,
    utm_medium: &'a str,
    utm_campaign: &'a str,
    utm_content: &'a str,
    ad_id: &'a str,
    referrer: &'a str,
}

#[derive(Serialize)]
struct XRayOffer<'a> {
    offer_id: &'a str,
    code: &'a str,
    list_price_cents: i64,
    discount_cents: i64,
    final_price_cents: i64,
    arm: &'a str,
    policy_version: &'a str,
    propensity_score: f64,
    is_exploration: bool,
    retake_count: i64,
    issued_at: i64,
}

#[derive(Serialize)]
struct XRayOrder<'a> {
    order_id: &'a str,
    gross_cents: i64,
    discount_cents: i64,
    net_cents: i64,
    payment_mode: &'static str,
    payment_ref: String,
    purchased_at: i64,
}

#[derive(Serialize)]
struct SyntheticXRayOutput<'a> {
    scope: &'static str,
    is_synthetic: bool,
    visitor_id: &'a str,
    person_id: &'a str,
    email: &'a str,
    created_at: i64,
    reminder_opt_in: bool,
    unsubscribed_at: Option<i64>,
    attribution: XRayAttribution<'a>,
    branch_key: Option<&'static str>,
    answers: &'a BTreeMap<usize, usize>,
    exposures: Vec<XRayExposure<'a>>,
    ai_result: SleepBrief,
    offer: XRayOffer<'a>,
    order: Option<XRayOrder<'a>>,
    email_jobs: Vec<XRayEmailJob>,
    events: Vec<XRayEvent<'a>>,
}

#[inline(never)]
fn op_synthetic_xray(payload: &str) -> String {
    let (now_ms, extra_batches, email) = match de_input::parse_synthetic_xray(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        entry.ensure_search_index();
        entry.ensure_xray_index();
        let ds = &entry.dataset;
        let (Some(search_idx), Some(xray_idx)) =
            (entry.search_index.as_ref(), entry.xray_index.as_ref())
        else {
            return err_json(500, "Synthetic X-Ray index unavailable.");
        };

        let target_lower = email.trim().to_ascii_lowercase();
        let Some(offer) = search_idx.find_offer_by_email(ds, target_lower.as_str()) else {
            return err_json(404, "Synthetic visitor not found.");
        };
        let visit = search_idx.find_visit(ds, offer.visit_id.as_str());
        let order = search_idx.find_order(ds, offer.offer_id.as_str());

        let mut event_idxs: Vec<u32> = Vec::new();
        xray_idx.push_events_for_person(ds, offer.person_id.as_str(), &mut event_idxs);
        xray_idx.push_events_for_visit(ds, offer.visit_id.as_str(), &mut event_idxs);
        stable_sort(&mut event_idxs, &u32::cmp);
        event_idxs.dedup();

        let recorded: Vec<&RecordEvent> = event_idxs
            .iter()
            .filter_map(|&idx| ds.events.get(idx as usize))
            .collect();
        let event_ts = |kind: &str| {
            recorded
                .iter()
                .filter(|e| e.event_type == kind)
                .map(|e| e.occurred_at)
                .min()
        };

        let attempt_exposures = xray_idx.attempt_exposures(ds, offer.attempt_id.as_str());
        let exposures: Vec<XRayExposure<'_>> = attempt_exposures
            .iter()
            .map(|e| XRayExposure {
                step_index: e.step_index,
                question_key: e.question_key.as_str(),
                branch_key: e.branch_key.as_str(),
                answer_index: e.answer_index,
                latency_ms: e.latency_ms,
            })
            .collect();

        let brief = deterministic_sleep_brief(&offer.answers);
        let branch_key = offer.answers.get(&0).map(|&q1| branch_key_for_q1(q1));

        let welcome_created_at = offer.offered_at.min(now_ms);
        let welcome_sent_at = welcome_created_at.saturating_add(1_200).min(now_ms);
        let welcome_delivered_at = welcome_created_at.saturating_add(4_500).min(now_ms);
        let unsubscribed_at = event_ts("unsubscribe");

        let mut email_jobs = Vec::with_capacity(2);
        email_jobs.push(XRayEmailJob {
            id: format!("sim-welcome-{}", offer.offer_id),
            job_type: "welcome_code",
            status: "sent",
            provider_message_id: format!("sim_msg_{}", offer.offer_id),
            last_error: None,
            created_at: welcome_created_at,
            sent_at: welcome_sent_at,
            delivered_at: welcome_delivered_at,
            opened_at: event_ts("email_opened"),
            clicked_at: event_ts("email_clicked"),
        });
        let reminder_at = reminder_sent_at(offer.offered_at, now_ms, order.map(|o| o.ordered_at));
        if let Some(at) = reminder_at.filter(|_| offer.reminder_opt_in && !offer.unsubscribed) {
            email_jobs.push(XRayEmailJob {
                id: format!("sim-rem-{}", offer.offer_id),
                job_type: "reminder_48h",
                status: "sent",
                provider_message_id: format!("sim_rem_{}", offer.offer_id),
                last_error: None,
                created_at: at,
                sent_at: at,
                delivered_at: at.saturating_add(4_000).min(now_ms),
                opened_at: None,
                clicked_at: None,
            });
        }

        let timeline = visitor_timeline(
            visit,
            &attempt_exposures,
            offer,
            order,
            email_jobs.get(1).map(|j| j.sent_at),
            &recorded,
        );
        let events = timeline
            .iter()
            .map(|e| XRayEvent {
                id: e.event_id.as_str(),
                event_type: e.event_type.as_str(),
                detail: SyntheticEventDetail { synthetic: true },
                occurred_at: e.occurred_at.min(now_ms),
            })
            .collect();

        ok_json(&SyntheticXRayOutput {
            scope: "synthetic",
            is_synthetic: true,
            visitor_id: visit.map(|v| v.visitor_id.as_str()).unwrap_or(""),
            person_id: offer.person_id.as_str(),
            email: offer.email.as_str(),
            created_at: visit.map(|v| v.started_at).unwrap_or(offer.offered_at),
            reminder_opt_in: offer.reminder_opt_in,
            unsubscribed_at,
            attribution: XRayAttribution {
                utm_source: visit
                    .and_then(|v| v.utm_source.as_deref())
                    .unwrap_or("direct"),
                utm_medium: visit.and_then(|v| v.utm_medium.as_deref()).unwrap_or(""),
                utm_campaign: visit.and_then(|v| v.utm_campaign.as_deref()).unwrap_or(""),
                utm_content: visit.and_then(|v| v.utm_content.as_deref()).unwrap_or(""),
                ad_id: visit.and_then(|v| v.ad_id.as_deref()).unwrap_or(""),
                referrer: visit.and_then(|v| v.referrer.as_deref()).unwrap_or(""),
            },
            branch_key,
            answers: &offer.answers,
            exposures,
            ai_result: brief,
            offer: XRayOffer {
                offer_id: offer.offer_id.as_str(),
                code: offer.offer_code.as_str(),
                list_price_cents: offer.list_price_cents,
                discount_cents: offer.discount_cents,
                final_price_cents: offer.final_price_cents,
                arm: offer.arm.as_str(),
                policy_version: offer.policy_version.as_str(),
                propensity_score: offer.propensity_score,
                is_exploration: offer.is_exploration,
                retake_count: i64::from(offer.is_retake_return),
                issued_at: offer.offered_at,
            },
            order: order.map(|o| XRayOrder {
                order_id: o.order_id.as_str(),
                gross_cents: o.list_price_cents,
                discount_cents: o.discount_cents,
                net_cents: o.net_paid_cents,
                payment_mode: "synthetic_seed",
                payment_ref: format!("synth_{}", o.order_id),
                purchased_at: o.ordered_at,
            }),
            email_jobs,
            events,
        })
    })
}

#[inline(never)]
fn op_generate_code(payload: &str) -> String {
    let (seed_lo, seed_hi) = match de_input::parse_seed_payload(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let seed = ((seed_hi as u64) << 32) | (seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let mut out = String::with_capacity(44);
    out.push_str("{\"ok\":true,\"data\":{\"code\":\"ORIENT-");
    for _ in 0..6 {
        let idx = rng.gen_range(0..CODE_ALPHABET.len());
        out.push(CODE_ALPHABET[idx] as char);
    }
    out.push_str("\"}}");
    out
}

fn is_mailable_domain(domain: &str) -> bool {
    let Some((_, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !tld.chars().all(|c| c.is_ascii_digit())
        && domain.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| {
                    if c.is_ascii() {
                        c.is_ascii_alphanumeric() || c == '-'
                    } else {
                        !matches!(c, '\u{ad}' | '\u{200b}' | '\u{2060}' | '\u{feff}')
                    }
                })
        })
}

#[inline(never)]
fn op_canonical_email(payload: &str) -> String {
    let email = match de_input::parse_email_payload(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    let normalized = email.trim().to_lowercase();
    let valid = normalized.len() >= 5
        && normalized.len() <= 254
        && !normalized
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        && normalized.matches('@').count() == 1
        && normalized
            .split_once('@')
            .map(|(local, domain)| {
                !local.is_empty()
                    && !local.starts_with('.')
                    && !local.ends_with('.')
                    && !local.contains("..")
                    && !local.contains(['<', '>', '"', '\'', ',', '\\'])
                    && is_mailable_domain(domain)
            })
            .unwrap_or(false);
    if !valid {
        return err_json(400, "Please enter a valid email address.");
    }
    let mut out = String::with_capacity(42 + normalized.len());
    out.push_str("{\"ok\":true,\"data\":{\"email_normalized\":");
    push_json_str(&mut out, &normalized);
    out.push_str("}}");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn canonical_email(email: &str) -> Value {
        serde_json::from_str(&dispatch_json(
            &json!({ "op": "canonical_email", "payload": { "email": email } }).to_string(),
        ))
        .unwrap()
    }

    #[test]
    fn canonical_email_rejects_undeliverable_domains() {
        for bad in [
            "z@ex.com,",
            "z@ex.com;",
            "z@ex.com.",
            "z@.ex.com",
            "z@ex..com",
            "z@ex",
            "z@excom",
            "z@ex.123",
            "z@127.0.0.1",
            "z@-ex.com",
            "z@ex-.com",
            "z@mail.-ex.com",
            "z@ex.-com",
            "z@ex.com-",
            "z@ex com.com",
            "z@ex\u{a0}x.com",
            "z@ex.com\u{200b}",
            "z@",
        ] {
            let r = canonical_email(bad);
            assert_eq!(r["ok"], false, "must reject {bad:?}");
            assert_eq!(r["status"], 400, "{bad:?}");
        }
        for c in "<>\"',\\; \t\n()[]:/!#$%&*+=?^`{|}~_".chars() {
            for bad in [
                format!("z@{c}ex.com"),
                format!("z@e{c}x.com"),
                format!("z@ex{c}.com"),
                format!("z@ex.{c}com"),
                format!("z@ex.c{c}om"),
            ] {
                assert_eq!(canonical_email(&bad)["ok"], false, "must reject {bad:?}");
            }
        }
    }

    #[test]
    fn canonical_email_keeps_valid_addresses_byte_for_byte() {
        let locals = [
            "z",
            "first.last",
            "first.last+tag",
            "a+b+c",
            "under_score",
            "dash-ed",
            "123",
            "j\u{f6}rg",
        ];
        let domains = [
            "ex.com",
            "gmail.com",
            "mail.ex.co.uk",
            "a-b.example",
            "x--y.org",
            "123.com",
            "1.2.example",
            "ex.c0m",
            "xn--bcher-kva.example",
            "b\u{fc}cher.example",
            "ex.xn--p1ai",
        ];
        for local in locals {
            for domain in domains {
                let email = format!("{local}@{domain}");
                for input in [
                    email.clone(),
                    email.to_uppercase(),
                    format!(" \t{email}\r\n"),
                ] {
                    let r = canonical_email(&input);
                    assert_eq!(r["ok"], true, "must accept {input:?}");
                    assert_eq!(r["data"]["email_normalized"], email, "{input:?}");
                }
            }
        }
    }

    #[test]
    fn wasm_dispatch_runs_quiz_bandit_and_synthetic_report() {
        let schema_raw = dispatch_json(r#"{"op":"quiz_schema"}"#);
        let schema_v: Value = serde_json::from_str(&schema_raw).unwrap();
        assert_eq!(schema_v["ok"], true);
        assert_eq!(schema_v["data"]["total_steps"], 7);

        let v1 = dispatch_json(
            r#"{"op":"validate_answer","payload":{"current_answers":{},"step_index":0,"answer_index":1}}"#,
        );
        let v1_val: Value = serde_json::from_str(&v1).unwrap();
        assert_eq!(v1_val["ok"], true);
        assert_eq!(v1_val["data"]["branch_key"], "wake_3am");

        let v2_bad = dispatch_json(
            r#"{"op":"validate_answer","payload":{"current_answers":{},"step_index":1,"answer_index":0}}"#,
        );
        let v2_bad_val: Value = serde_json::from_str(&v2_bad).unwrap();
        assert_eq!(v2_bad_val["ok"], false);
        assert_eq!(v2_bad_val["status"], 400);

        let prior_raw = dispatch_json(r#"{"op":"policy_prior","payload":{"version":"v1-cf"}}"#);
        let prior_val: Value = serde_json::from_str(&prior_raw).unwrap();
        let assign_raw = dispatch_json(
            &json!({
                "op": "assign_discount",
                "payload": {
                    "policy": prior_val["data"],
                    "answers": { "0": 1, "1": 1, "2": 0, "3": 2, "4": 1, "5": 0, "6": 0 },
                    "seed_lo": 42,
                    "seed_hi": 99
                }
            })
            .to_string(),
        );
        let assign_val: Value = serde_json::from_str(&assign_raw).unwrap();
        assert_eq!(assign_val["ok"], true);
        let d = assign_val["data"]["discount_cents"].as_i64().unwrap();
        assert!(DISCOUNT_TIERS_CENTS.contains(&d));

        let synth_raw = dispatch_json(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        );
        let synth_val: Value = serde_json::from_str(&synth_raw).unwrap();
        assert_eq!(synth_val["ok"], true);
        assert_eq!(synth_val["data"]["kpis"]["total_visits"], 3600);
        assert_eq!(
            synth_val["data"]["intent_leaderboard"]
                .as_array()
                .unwrap()
                .len(),
            40
        );
        assert!(synth_val["data"]["kpis"]["total_orders"].as_u64().unwrap() > 0);
        assert!(!synth_val["data"]["policy_summary"]
            .as_array()
            .unwrap()
            .is_empty());

        let srm = &synth_val["data"]["srm"];
        for (check, min_n) in [
            ("arm_split", 20),
            ("random_price_split", 20),
            ("promotion_gate", 30),
        ] {
            assert_eq!(srm[check]["min_n"], min_n, "{check}");
            assert_eq!(srm[check]["status"], "passed", "{check}");
            assert!(srm[check]["total_n"].as_u64().unwrap() >= min_n, "{check}");
        }

        // CAC-to-Zero attribution fields & zero-CAC partner referral channel
        let ad_rows = synth_val["data"]["ad_attribution"].as_array().unwrap();
        assert!(!ad_rows.is_empty());
        let mut saw_zero_cac_referral = false;
        let mut saw_paid_channel = false;
        for row in ad_rows {
            let max_cac = row["max_cac_cents"].as_i64().unwrap();
            assert!(max_cac >= 0, "max_cac_cents must be non-negative");
            let is_zero_cac = row["is_zero_cac"].as_bool().unwrap();
            let action = row["channel_action"].as_str().unwrap();
            assert!(
                ["organic", "scale", "hold", "pause"].contains(&action),
                "unexpected channel_action: {action}"
            );
            if is_zero_cac {
                assert_eq!(action, "organic");
            } else {
                assert_ne!(action, "organic");
                saw_paid_channel = true;
            }
            if row["source"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("referral"))
            {
                assert!(
                    is_zero_cac,
                    "referral channel must have is_zero_cac == true"
                );
                assert_eq!(action, "organic");
                assert!(row["visits"].as_u64().unwrap() > 0);
                saw_zero_cac_referral = true;
            }
        }
        assert!(
            saw_zero_cac_referral,
            "synthetic_report ad_attribution must include a zero-CAC referral channel"
        );
        assert!(
            saw_paid_channel,
            "synthetic_report ad_attribution must also include paid channels"
        );

        // Email validation rejects malformed/injection inputs
        for bad in [
            "a@b@c.com",
            "a..b@c.com",
            "a@b..com",
            "a\nb@c.com",
            ".a@b.com",
            "a<b@c.com",
            "a>b@c.com",
            "a\"b@c.com",
            "a'b@c.com",
            "a,b@c.com",
            "a\\b@c.com",
        ] {
            let r: Value = serde_json::from_str(&dispatch_json(
                &json!({ "op": "canonical_email", "payload": { "email": bad } }).to_string(),
            ))
            .unwrap();
            assert_eq!(r["ok"], false, "Must reject malformed email: {bad}");
        }

        // Synthetic search matches utm_source and X-Ray returns non-empty visitor_id
        let vis_val: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"synthetic_visitors","payload":{"now_ms":1798500000000,"extra_batches":0,"query":"google"}}"#,
        ))
        .unwrap();
        let matches = vis_val["data"]["matches"].as_array().unwrap();
        assert!(!matches.is_empty());
        let first_email = matches[0]["email"].as_str().unwrap();
        let xray_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_xray",
                "payload": { "now_ms": 1798500000000_i64, "extra_batches": 0, "email": first_email }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(xray_val["ok"], true);
        assert!(!xray_val["data"]["visitor_id"].as_str().unwrap().is_empty());

        // Synthetic report exposes 5-fold cross-validated L2 logistic model calibration metrics
        assert!(
            synth_val["data"]["model_calibration"]["roc_auc"]
                .as_f64()
                .unwrap()
                > 0.55
        );
        assert_eq!(
            synth_val["data"]["model_calibration"]["method"]
                .as_str()
                .unwrap(),
            "l2_logistic_cv5_temp"
        );

        // SRM promotion gate blocks skewed arm splits and promotes balanced splits
        let blocked: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": [],
                    "policy_version": "v2-test",
                    "existing_snapshot_count": 0,
                    "now_ms": 1798500000000_i64,
                    "bandit_net_contribution_cents": 200.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [5, 95],
                    "holdout_discount_counts": [2, 2, 1],
                    "current_policy": prior_val["data"]
                }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(blocked["ok"], true);
        assert_eq!(blocked["data"]["srm_blocked"], true);
        assert_eq!(blocked["data"]["promoted"], false);
        assert_eq!(blocked["data"]["policy"]["policy_version"], "v1-cf");

        let allowed: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": [],
                    "policy_version": "v2-test",
                    "existing_snapshot_count": 0,
                    "now_ms": 1798500000000_i64,
                    "bandit_net_contribution_cents": 200.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [31, 69],
                    "holdout_discount_counts": [10, 11, 10],
                    "current_policy": prior_val["data"]
                }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(allowed["ok"], true);
        assert_eq!(allowed["data"]["srm_blocked"], false);
        assert_eq!(allowed["data"]["promoted"], true);
        assert_eq!(allowed["data"]["policy"]["policy_version"], "v2-test");
        let expected_ratios = allowed["data"]["arm_srm"]["expected_ratios"]
            .as_array()
            .unwrap();
        assert_eq!(expected_ratios.len(), 2);
        assert!((expected_ratios[0].as_f64().unwrap() - RANDOM_HOLDOUT_PROB).abs() < 1e-12);
        assert!((expected_ratios[1].as_f64().unwrap() - (1.0 - RANDOM_HOLDOUT_PROB)).abs() < 1e-12);
    }

    #[test]
    fn both_report_scopes_carry_the_onboarding_section() {
        let real = |onboarding: &str| -> Value {
            let raw = dispatch_json(&format!(
                r#"{{"op":"build_real_report","payload":{{"now_ms":1790000000000,"visits":[],
                "exposures":[],"offers":[],"orders":[],"events":[],"policy_history":[]{onboarding}}}}}"#
            ));
            serde_json::from_str(&raw).unwrap()
        };
        let empty = real(
            r#","onboarding":{"answer_changes":[],"checkout_starts":[],"repeat_attempt_ids":[],"landing":null}"#,
        );
        let onb = &empty["data"]["onboarding"];
        assert_eq!(onb["basis"]["attempts"], 0);
        assert_eq!(onb["landing"]["recorded"], false);
        assert_eq!(onb["findings"].as_array().unwrap().len(), 5);
        assert!(onb["findings"][0]["value"].is_null());
        assert_eq!(
            real("")["ok"],
            false,
            "a missing section is an error, not zeros"
        );

        let raw = dispatch_json(r#"{"op":"synthetic_report","payload":{"now_ms":1790000000000}}"#);
        let sim: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(sim["data"]["scope"], "synthetic");
        assert_eq!(sim["data"]["onboarding"]["landing"]["recorded"], true);
        assert_eq!(sim["data"]["onboarding"]["pace"]["status"], "ready");
        if let Some(findings) = sim["data"]["onboarding"]["findings"].as_array() {
            assert_eq!(findings.len(), 5);
            assert!(findings.iter().all(|f| f["status"] == "ready"));
        }
    }

    #[test]
    fn boxed_slice_ffi_allocation_matches_wasm_dealloc_layout() {
        let output = dispatch_json(r#"{"op":"constants"}"#);
        let expected = output.clone();
        let boxed = output.into_bytes().into_boxed_slice();
        assert!(!boxed.is_empty());
        let len = boxed.len();
        let ptr = Box::into_raw(boxed) as *mut u8;
        // SAFETY: `ptr` comes from `Box::into_raw` on a non-empty `Box<[u8]>` of length `len`,
        // so `ptr..ptr+len` is valid initialized UTF-8 with exact allocation capacity `len`.
        let roundtrip = unsafe {
            let slice = std::slice::from_raw_parts(ptr, len);
            let s = std::str::from_utf8(slice).unwrap().to_string();
            wasm_dealloc(ptr, len);
            s
        };
        assert_eq!(roundtrip, expected);
    }

    #[test]
    fn synthetic_visitors_returns_top_50_sorted_desc_and_matches_ascii_case_insensitively() {
        let now_ms = 1_798_500_000_000_i64;
        let all_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "" }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(all_val["ok"], true);
        let total = all_val["data"]["total"].as_u64().unwrap();
        let matches = all_val["data"]["matches"].as_array().unwrap();
        assert!(total > 50);
        assert_eq!(matches.len(), 50);

        let export_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "", "all": true }
            })
            .to_string(),
        ))
        .unwrap();
        let export_rows = export_val["data"]["matches"].as_array().unwrap();
        assert_eq!(export_val["data"]["total"].as_u64().unwrap(), total);
        assert_eq!(export_rows.len() as u64, total);
        assert!(export_rows.iter().all(|r| r["is_synthetic"] == true));
        assert!(export_rows
            .windows(2)
            .all(|p| p[0]["offered_at"].as_i64() >= p[1]["offered_at"].as_i64()));
        for pair in matches.windows(2) {
            let a = pair[0]["offered_at"].as_i64().unwrap();
            let b = pair[1]["offered_at"].as_i64().unwrap();
            assert!(a >= b);
        }

        let max_offered_at = with_synthetic_dataset(now_ms, 0, |ds| {
            ds.offers.iter().map(|o| o.offered_at).max().unwrap()
        });
        assert_eq!(matches[0]["offered_at"].as_i64().unwrap(), max_offered_at);

        let upper_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "  GoOgLe  " }
            })
            .to_string(),
        ))
        .unwrap();
        let lower_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "google" }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(upper_val["data"]["total"], lower_val["data"]["total"]);
        assert!(upper_val["data"]["total"].as_u64().unwrap() > 0);
        assert!(contains_ascii_case_insensitive("ORION-AB12CD", "ab12"));
        assert!(!contains_ascii_case_insensitive("ab", "abc"));
        assert!(contains_ascii_case_insensitive("", ""));
    }

    #[test]
    fn synthetic_xray_clamps_welcome_and_unsubscribe_timestamps_to_now_ms() {
        let now_ms = 1_798_500_000_000_i64;
        let target_emails: Vec<String> = with_synthetic_dataset(now_ms, 0, |ds| {
            let mut sorted: Vec<&RecordOffer> = ds.offers.iter().collect();
            sorted.sort_by_key(|o| std::cmp::Reverse(o.offered_at));
            let mut emails: Vec<String> = sorted.iter().take(15).map(|o| o.email.clone()).collect();
            for o in &ds.offers {
                if o.unsubscribed && (now_ms - o.offered_at) < 3_600_000 {
                    emails.push(o.email.clone());
                }
            }
            if let Some(unsub) = ds.offers.iter().find(|o| o.unsubscribed) {
                emails.push(unsub.email.clone());
            }
            if let Some(off) = ds
                .orders
                .first()
                .and_then(|ord| ds.offers.iter().find(|o| o.offer_id == ord.offer_id))
            {
                emails.push(off.email.clone());
            }
            emails
        });
        assert!(!target_emails.is_empty());

        for email in target_emails {
            let xray_val: Value = serde_json::from_str(&dispatch_json(
                &json!({
                    "op": "synthetic_xray",
                    "payload": { "now_ms": now_ms, "extra_batches": 0, "email": email }
                })
                .to_string(),
            ))
            .unwrap();
            assert_eq!(xray_val["ok"], true);
            if let Some(unsub_at) = xray_val["data"]["unsubscribed_at"].as_i64() {
                assert!(unsub_at <= now_ms);
            }
            let jobs = xray_val["data"]["email_jobs"].as_array().unwrap();
            for job in jobs {
                for field in [
                    "created_at",
                    "sent_at",
                    "delivered_at",
                    "opened_at",
                    "clicked_at",
                ] {
                    if let Some(ts) = job[field].as_i64() {
                        assert!(ts <= now_ms);
                    }
                }
                if job["job_type"] == "welcome_code" {
                    let created = job["created_at"].as_i64().unwrap();
                    let sent = job["sent_at"].as_i64().unwrap();
                    let delivered = job["delivered_at"].as_i64().unwrap();
                    assert!(created <= sent);
                    assert!(sent <= delivered);
                    if let Some(opened) = job["opened_at"].as_i64() {
                        assert!(delivered <= opened);
                        assert!(opened <= now_ms);
                    }
                    if let Some(clicked) = job["clicked_at"].as_i64() {
                        assert!(job["opened_at"].as_i64().unwrap() <= clicked);
                        assert!(clicked <= now_ms);
                    }
                }
            }
        }
    }

    #[test]
    fn proof_is_in_both_scopes_and_live_stays_pending_when_empty() {
        let proof = |req: &str| -> Value {
            let res: Value = serde_json::from_str(&dispatch_json(req)).unwrap();
            assert_eq!(res["ok"], true, "{res}");
            res["data"]["proof"].clone()
        };
        let live = proof(
            r#"{"op":"build_real_report","payload":{"now_ms":1798500000000,"visits":[],"exposures":[],"offers":[],"orders":[],"events":[],"policy_history":[],"onboarding":{"answer_changes":[],"checkout_starts":[],"repeat_attempt_ids":[],"landing":null}}}"#,
        );
        assert_eq!(live["clock"]["status"], "pending");
        assert_eq!(live["clock"]["more_needed"], 20);
        assert_eq!(live["clock"]["result"], Value::Null);
        assert_eq!(live["answers"].as_array().unwrap().len(), 40);
        assert!(live["findings"].as_array().unwrap().is_empty());

        let simulated = proof(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        );
        assert_eq!(simulated["clock"]["status"], "ready");
        assert!(simulated["clock"]["result"]["percent"].as_f64().unwrap() > 0.0);
        assert!(!simulated["findings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn synthetic_cache_reuses_report_json_and_indexes_xray_without_duplicates() {
        let now_ms = 1_798_500_000_000_i64;
        let req_b0 =
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#;
        let first = dispatch_json(req_b0);
        let second = dispatch_json(req_b0);
        assert_eq!(first, second);

        let req_b1 =
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":1}}"#;
        let expanded = dispatch_json(req_b1);
        assert_ne!(first, expanded);
        let parsed_expanded = serde_json::from_str::<Value>(&expanded);
        assert!(parsed_expanded.is_ok());
        if let Ok(val) = parsed_expanded {
            assert_eq!(val["ok"], true);
            assert_eq!(val["data"]["kpis"]["total_visits"], 4100);
        }

        let target_email = with_synthetic_dataset(now_ms, 1, |ds| {
            ds.offers
                .last()
                .map(|o| o.email.clone())
                .unwrap_or_default()
        });
        assert!(!target_email.is_empty());

        let xray_raw = dispatch_json(
            &json!({
                "op": "synthetic_xray",
                "payload": {
                    "now_ms": now_ms,
                    "extra_batches": 1,
                    "email": target_email.to_ascii_uppercase()
                }
            })
            .to_string(),
        );
        let parsed_xray = serde_json::from_str::<Value>(&xray_raw);
        assert!(parsed_xray.is_ok());
        if let Ok(xray) = parsed_xray {
            assert_eq!(xray["ok"], true);
            assert_eq!(
                xray["data"]["email"].as_str().map(str::to_ascii_lowercase),
                Some(target_email.to_ascii_lowercase())
            );
            let events_opt = xray["data"]["events"].as_array();
            assert!(events_opt.is_some());
            if let Some(events) = events_opt {
                let mut seen_ids = std::collections::HashSet::with_capacity(events.len());
                let mut prev_ts = i64::MIN;
                for ev in events {
                    let ts = ev["occurred_at"].as_i64().unwrap_or(i64::MIN);
                    assert!(ts >= prev_ts);
                    prev_ts = ts;
                    if let Some(id) = ev["id"].as_str() {
                        assert!(seen_ids.insert(id.to_string()));
                    }
                }
            }
            let exposures_opt = xray["data"]["exposures"].as_array();
            assert!(exposures_opt.is_some());
            if let Some(exposures) = exposures_opt {
                assert!(!exposures.is_empty());
                let mut prev_step = 0_u64;
                for ex in exposures {
                    let step = ex["step_index"].as_u64().unwrap_or(0);
                    assert!(step >= prev_step);
                    prev_step = step;
                }
            }
        }

        let missing_raw = dispatch_json(
            r#"{"op":"synthetic_xray","payload":{"now_ms":1798500000000,"extra_batches":1,"email":"nobody@invalid.test"}}"#,
        );
        let parsed_missing = serde_json::from_str::<Value>(&missing_raw);
        assert!(parsed_missing.is_ok());
        if let Ok(missing) = parsed_missing {
            assert_eq!(missing["ok"], false);
            assert_eq!(missing["status"], 404);
        }
    }

    #[test]
    fn helium_diagnostics_refit_contextual_assign_and_report_intelligence() {
        let diag_res = serde_json::from_str::<Value>(&dispatch_json(r#"{"op":"diagnostics"}"#));
        assert!(diag_res.is_ok());
        if let Ok(diag) = diag_res {
            assert_eq!(diag["ok"], true);
            assert_eq!(diag["data"]["engine_version"], "orient-causal-v2");
            assert_eq!(
                diag["data"]["capabilities"],
                json!([
                    "laplace_ts",
                    "hierarchical_eb",
                    "cadr_ope",
                    "msprt_srm",
                    "multi_axis_heavy_ranker",
                    "voi_onboarding",
                    "media_intelligence"
                ])
            );
            assert_eq!(diag["data"]["excluded_pricing_steps"], json!([0, 1, 3]));
            assert_eq!(
                diag["data"]["commercial_pricing_steps"],
                json!([2, 4, 5, 6])
            );
        }

        // Build >= 120 observations with age_days to trigger contextual_laplace_ts in refit_policy.
        let mut observations = Vec::with_capacity(150);
        for i in 0..150_usize {
            let q3 = i % 4;
            let q5 = (i / 4) % 4;
            let q6 = (i / 16) % 4;
            let q7 = (i / 64) % 4;
            let discount = DISCOUNT_TIERS_CENTS[i % 3];
            let conv = (q7 == 0 && (i % 3 != 0 || discount == 1000))
                || (q6 == 0 && discount == 1000)
                || (i % 7 == 0);
            observations.push(json!({
                "answers": {
                    "0": i % 4,
                    "1": (i * 3) % 4,
                    "2": q3,
                    "3": (i * 5) % 4,
                    "4": q5,
                    "5": q6,
                    "6": q7
                },
                "discount_cents": discount,
                "converted_7d": conv,
                "age_days": (i % 21) as f64
            }));
        }

        let refit_raw = dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": observations,
                    "policy_version": "v2-ctx",
                    "existing_snapshot_count": 2,
                    "now_ms": 1_798_500_000_000_i64,
                    "bandit_net_contribution_cents": 220.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [30, 70],
                    "holdout_discount_counts": [10, 10, 10]
                }
            })
            .to_string(),
        );
        let refit_res = serde_json::from_str::<Value>(&refit_raw);
        assert!(refit_res.is_ok());
        if let Ok(refit) = refit_res {
            assert_eq!(refit["ok"], true);
            assert_eq!(refit["data"]["promoted"], true);
            assert_eq!(refit["data"]["pricing_mode"], "contextual_laplace_ts");
            let seq_e = refit["data"]["sequential_srm_e_value"]
                .as_f64()
                .unwrap_or(-1.0);
            let seq_p = refit["data"]["sequential_srm_always_valid_p"]
                .as_f64()
                .unwrap_or(-1.0);
            assert!(seq_e.is_finite() && seq_e > 0.0);
            assert!(seq_p.is_finite() && seq_p > 0.05 && seq_p <= 1.0);

            let assign_raw = dispatch_json(
                &json!({
                    "op": "assign_discount",
                    "payload": {
                        "policy": refit["data"]["policy"],
                        "answers": { "0": 1, "1": 2, "2": 1, "3": 0, "4": 1, "5": 0, "6": 0 },
                        "seed_lo": 7,
                        "seed_hi": 11
                    }
                })
                .to_string(),
            );
            let assign_res = serde_json::from_str::<Value>(&assign_raw);
            assert!(assign_res.is_ok());
            if let Ok(assign) = assign_res {
                assert_eq!(assign["ok"], true);
                let disc = assign["data"]["discount_cents"].as_i64().unwrap_or(0);
                assert!(DISCOUNT_TIERS_CENTS.contains(&disc));
            }
        }

        let synth_res = serde_json::from_str::<Value>(&dispatch_json(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        ));
        assert!(synth_res.is_ok());
        if let Ok(synth) = synth_res {
            assert_eq!(synth["ok"], true);
            let intel = &synth["data"]["intelligence"];
            assert_eq!(intel["engine_version"], "orient-causal-v2");
            assert_eq!(intel["pricing_mode"], "contextual_laplace_ts");
            assert_eq!(intel["contextual_pricing_active"], true);
            assert_eq!(intel["sequential_srm_safe"], true);
            assert!(intel["top_voi_question_key"]
                .as_str()
                .is_some_and(|s| !s.is_empty()));
            assert!(intel["top_voi_cents_per_min"]
                .as_f64()
                .is_some_and(|v| v > 0.0));
            assert!(synth["data"]["media_intelligence"]["channels"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty()));
        }
    }

    #[test]
    fn refit_policy_blocks_sequential_srm_breaches_and_freezes_current_policy() {
        let frozen = BanditPolicy::default_prior("v1-frozen-check");
        let run_refit = |arms: [usize; 2], holdout: [usize; 3]| -> Value {
            let raw = dispatch_json(
                &json!({
                    "op": "refit_policy",
                    "payload": {
                        "observations": [],
                        "policy_version": "v2-candidate",
                        "existing_snapshot_count": 3,
                        "now_ms": 1_798_500_000_000_i64,
                        "bandit_net_contribution_cents": 190.0,
                        "random_net_contribution_cents": 175.0,
                        "arm_counts": arms,
                        "holdout_discount_counts": holdout,
                        "current_policy": frozen
                    }
                })
                .to_string(),
            );
            serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)
        };

        let skewed_arm = run_refit([10, 90], [3, 4, 3]);
        assert_eq!(skewed_arm["ok"], true);
        assert_eq!(skewed_arm["data"]["srm_blocked"], true);
        assert_eq!(skewed_arm["data"]["promoted"], false);
        assert_eq!(skewed_arm["data"]["sequential_srm_alert"], true);
        assert_eq!(
            skewed_arm["data"]["policy"]["policy_version"],
            "v1-frozen-check"
        );

        let skewed_holdout = run_refit([30, 70], [28, 1, 1]);
        assert_eq!(skewed_holdout["ok"], true);
        assert_eq!(skewed_holdout["data"]["srm_blocked"], true);
        assert_eq!(skewed_holdout["data"]["promoted"], false);
        assert_eq!(skewed_holdout["data"]["sequential_srm_alert"], true);
        assert_eq!(
            skewed_holdout["data"]["policy"]["policy_version"],
            "v1-frozen-check"
        );

        let balanced = run_refit([30, 70], [10, 10, 10]);
        assert_eq!(balanced["ok"], true);
        assert_eq!(balanced["data"]["srm_blocked"], false);
        assert_eq!(balanced["data"]["promoted"], true);
        assert_eq!(balanced["data"]["sequential_srm_alert"], false);
        assert_eq!(balanced["data"]["policy"]["policy_version"], "v2-candidate");
    }

    #[test]
    fn arrival_cells_gate_rates_and_intervals_in_json_and_reject_mixed_input() {
        let mut payload = json!({
            "now_ms": 1790000000000_i64, "visits": [], "offers": [], "orders": [], "events": [],
            "policy_history": [], "onboarding": {"answer_changes": [], "checkout_starts": [],
                "repeat_attempt_ids": [], "landing": null},
            "exposures": (0..20).map(|i| json!({
                "attempt_id": i.to_string(), "visit_id": i.to_string(), "visitor_id": i.to_string(),
                "step_index": 0, "question_key": "q1_disruption", "branch_key": "core",
                "shown_at": 1789900000000_i64, "is_synthetic": false
            })).collect::<Vec<_>>()
        });
        let report = |p: &Value| -> Value {
            serde_json::from_str(&op_build_real_report(&p.to_string())).unwrap_or(Value::Null)
        };
        let cell = |p: &Value| -> Value {
            let r = report(p);
            let a = &r["data"]["onboarding"]["arrivals"];
            assert_eq!(a["timezone_label"], "PT");
            a["cells"]
                .as_array()
                .and_then(|arr| arr.iter().find(|c| c["starts"] != 0))
                .cloned()
                .unwrap_or(Value::Null)
        };
        let ready = cell(&payload);
        assert_eq!(ready["finish_rate"], 0.0);
        assert_eq!(ready["ci_high"], 0.161125);
        payload["exposures"][19]["is_synthetic"] = json!(true);
        assert_eq!(report(&payload)["ok"], false);
        if let Some(arr) = payload["exposures"].as_array_mut() {
            arr.pop();
        }
        let pending = cell(&payload);
        assert_eq!(pending["n"], 19);
        for field in ["finish_rate", "ci_low", "ci_high"] {
            assert_eq!(pending.get(field), Some(&Value::Null));
        }
    }

    #[test]
    fn synthetic_xray_matches_recorded_mail_consent_payment_and_exploration() {
        let now = 1_798_500_000_000_i64;
        let offers = with_synthetic_dataset(now, 0, |ds| ds.offers.clone());
        let mut explored = 0;
        let mut reminders = 0;
        let mut unopened = 0;
        for offer in &offers {
            let raw = op_synthetic_xray(
                &json!({ "now_ms": now, "extra_batches": 0, "email": offer.email }).to_string(),
            );
            let response: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let x = &response["data"];
            assert_eq!(x["is_synthetic"], true);
            assert_eq!(x["offer"]["is_exploration"], offer.is_exploration);
            assert!(x["offer"].get("unsubscribe_token").is_none());
            if offer.arm == "bandit" && offer.is_exploration {
                explored += 1;
            }
            let event_at = |kind: &str| {
                x["events"]
                    .as_array()
                    .and_then(|arr| arr.iter().find(|e| e["event_type"] == kind))
                    .and_then(|e| e["occurred_at"].as_i64())
            };
            let Some(jobs) = x["email_jobs"].as_array() else {
                assert!(x["email_jobs"].is_array());
                return;
            };
            assert_eq!(jobs[0].get("last_error"), Some(&Value::Null));
            assert_eq!(jobs[0]["opened_at"].as_i64(), event_at("email_opened"));
            assert_eq!(jobs[0]["clicked_at"].as_i64(), event_at("email_clicked"));
            assert_eq!(x["unsubscribed_at"].as_i64(), event_at("unsubscribe"));
            unopened += usize::from(event_at("email_opened").is_none());
            let due = offer.offered_at + 48 * 3_600_000;
            let paid = x["order"]["purchased_at"].as_i64();
            let sent = offer.reminder_opt_in
                && !offer.unsubscribed
                && due <= now
                && paid.is_none_or(|ts| ts > due);
            let status = if offer.unsubscribed {
                "unsubscribed"
            } else if !offer.reminder_opt_in {
                "no_opt_in"
            } else if sent {
                "sent"
            } else {
                "opted_in"
            };
            assert_eq!(offer.reminder_status, status);
            assert_eq!(event_at("reminder_sent"), sent.then_some(due));
            assert_eq!(jobs.len(), 1 + usize::from(sent));
            if sent {
                reminders += 1;
                assert_eq!(jobs[1]["job_type"], "reminder_48h");
                assert_eq!(jobs[1]["created_at"], due);
                assert_eq!(jobs[1]["sent_at"], due);
                assert_eq!(jobs[1].get("last_error"), Some(&Value::Null));
                assert!(jobs[1]["delivered_at"].as_i64().is_some_and(|t| t <= now));
            }
        }
        assert!(explored > 0 && reminders > 0 && unopened > 0);
        let mut legacy = serde_json::to_value(&offers[0]).unwrap_or(Value::Null);
        if let Some(obj) = legacy.as_object_mut() {
            obj.remove("is_exploration");
        }
        let parsed_legacy = serde_json::from_value::<RecordOffer>(legacy);
        assert!(parsed_legacy.is_ok_and(|o| !o.is_exploration));
    }

    #[test]
    fn synthetic_cache_wraps_from_batch_22_to_worker_requested_batch_one() {
        let now = 1_798_500_000_000_i64;
        for batch in [0, 1, 22, 1] {
            with_synthetic_dataset(now, batch, |ds| {
                assert_eq!(ds.visits.len(), 3600 + batch as usize * 500);
                assert_eq!(ds.policy_history.len(), 5 + batch as usize);
            });
        }
    }

    #[test]
    fn raw_value_envelope_handles_omitted_null_escaped_op_and_invalid_payloads() {
        for req in [
            r#"{"op":"constants"}"#,
            r#"{"op":"constants","payload":null}"#,
            r#"{"op":"const\u0061nts","payload":{}}"#,
            r#"{"payload":{"extra":[true,false,null,-1.5e2,"a\"b\n"]},"op":"constants"}"#,
        ] {
            let v: Value = serde_json::from_str(&dispatch_json(req)).unwrap();
            assert_eq!(v["ok"], true, "{req}");
            assert_eq!(v["data"]["total_steps"], TOTAL_QUIZ_STEPS, "{req}");
        }

        // Quiz schema cache returns identical valid JSON across repeated calls.
        assert_eq!(
            dispatch_json(r#"{"op":"quiz_schema"}"#),
            dispatch_json(r#"{"op":"quiz_schema","payload":null}"#)
        );

        // Escaped email string + surrogate pair rejection/handling and legacy PolicyPoint without segment_winners.
        let esc_email: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"canonical_email","payload":{"email":"  Alice\\u002Btag\\u0040Example.Com "}}"#
                .replace("\\\\u", "\\u")
                .as_str(),
        ))
        .unwrap();
        assert_eq!(esc_email["ok"], true);
        assert_eq!(
            esc_email["data"]["email_normalized"],
            "alice+tag@example.com"
        );

        let legacy_report: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"build_real_report","payload":{"now_ms":1790000000000,"visits":[],"exposures":[],"offers":[],"orders":[],"events":[],"policy_history":[{"policy_version":"v1","day_index":1,"timestamp_ms":1790000000000,"mature_observations":0,"share_300":0.33,"share_600":0.33,"share_1000":0.34,"bandit_net_contribution_cents":0.0,"random_net_contribution_cents":0.0,"segment_winners":null}],"onboarding":{"answer_changes":[],"checkout_starts":[],"repeat_attempt_ids":[],"landing":null}}}"#,
        ))
        .unwrap();
        assert_eq!(legacy_report["ok"], true);

        let mut prior_pol: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"policy_prior","payload":{"version":"v1-null-check"}}"#,
        ))
        .unwrap();
        prior_pol["data"]["contextual_model"] = json!({
            "intercept": -1.2,
            "weights": [0.1, 0.2, 0.0],
            "temperature": 1.0,
            "calibration_bias": null,
            "chol_l": null,
            "trained_n": 10,
            "cv_roc_auc": 0.65,
            "cv_brier": 0.16
        });
        let null_ctx_assign: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "assign_discount",
                "payload": {
                    "policy": prior_pol["data"],
                    "answers": {"0": 0, "1": 0, "2": 0, "3": 0, "4": 0, "5": 0, "6": 0},
                    "seed_lo": 1,
                    "seed_hi": 2
                }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(null_ctx_assign["ok"], true);

        let deep_skip = format!(
            r#"{{"op":"constants","extra":{}{}}}"#,
            "[".repeat(70),
            "]".repeat(70)
        );
        for bad_req in [
            "",
            "[]",
            r#"{"op":123}"#,
            r#"{"op":"constants",}"#,
            r#"{"op":"constants"} trailing"#,
            r#"{"payload":{}}"#,
            r#"{"op":"synthetic_report"}"#,
            r#"{"op":"synthetic_report","payload":null}"#,
            r#"{"op":"synthetic_report","payload":[1,2,3]}"#,
            r#"{"op":"validate_answer","payload":"bad"}"#,
            r#"{"op":"build_real_report","payload":{"now_ms":1}}"#,
            r#"{"op":"canonical_email","payload":{"email":"\ud800"}}"#,
            r#"{"op":"synthetic_report","payload":{"now_ms":01}}"#,
            r#"{"op":"synthetic_report","payload":{"now_ms":1,"extra_batches":null}}"#,
            deep_skip.as_str(),
        ] {
            let v: Value = serde_json::from_str(&dispatch_json(bad_req)).unwrap();
            assert_eq!(v["ok"], false, "{bad_req}");
            assert_eq!(v["status"], 400, "{bad_req}");
        }

        let const_v: Value = serde_json::from_str(&dispatch_json(r#"{"op":"constants"}"#)).unwrap();
        assert_eq!(const_v["ok"], true);
        assert_eq!(const_v["data"]["quiz_version"], QUIZ_VERSION);
        assert_eq!(const_v["data"]["list_price_cents"], TEST_PRICE_CENTS);
        assert_eq!(const_v["data"]["cogs_cents"], ESTIMATED_COGS_CENTS);
        assert_eq!(
            const_v["data"]["discount_tiers_cents"],
            json!(DISCOUNT_TIERS_CENTS)
        );

        let diag_v: Value =
            serde_json::from_str(&dispatch_json(r#"{"op":"diagnostics"}"#)).unwrap();
        assert_eq!(diag_v["ok"], true);
        assert_eq!(diag_v["data"]["engine_version"], "orient-causal-v2");
        assert_eq!(diag_v["data"]["capabilities"].as_array().unwrap().len(), 7);
        assert_eq!(diag_v["data"]["excluded_pricing_steps"], json!([0, 1, 3]));
        assert_eq!(
            diag_v["data"]["commercial_pricing_steps"],
            json!([2, 4, 5, 6])
        );

        let code_v: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"generate_code","payload":{"seed_lo":123,"seed_hi":456}}"#,
        ))
        .unwrap();
        assert_eq!(code_v["ok"], true);
        let code_s = code_v["data"]["code"].as_str().unwrap();
        assert!(code_s.starts_with("ORIENT-") && code_s.len() == 13);

        let mut safe_brief = deterministic_sleep_brief(&BTreeMap::new());
        let ok_brief_v: Value = serde_json::from_str(&dispatch_json(
            &json!({ "op": "check_safe_brief", "payload": { "brief": safe_brief } }).to_string(),
        ))
        .unwrap();
        assert_eq!(ok_brief_v["data"]["safe"], true);
        safe_brief.headline = "Cures insomnia overnight".to_string();
        let bad_brief_v: Value = serde_json::from_str(&dispatch_json(
            &json!({ "op": "check_safe_brief", "payload": { "brief": safe_brief } }).to_string(),
        ))
        .unwrap();
        assert_eq!(bad_brief_v["data"]["safe"], false);

        let missing_xray: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"synthetic_xray","payload":{"now_ms":1798500000000,"extra_batches":0,"email":"nobody@missing.invalid"}}"#,
        ))
        .unwrap();
        assert_eq!(missing_xray["ok"], false);
        assert_eq!(missing_xray["status"], 404);
    }
}
