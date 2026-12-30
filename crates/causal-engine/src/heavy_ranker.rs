// Multi-task heavy ranker and entropy probe selector adapted from open-source feed ranking for causal funnels.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ActionProbs {
    pub p_purchase: f64,
    pub p_advisor_book: f64,
    pub p_partner_share: f64,
    pub p_email_engage: f64,
    pub p_unsubscribe: f64,
    pub p_fatigue_drop: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ActionWeights {
    pub w_purchase: f64,
    pub w_advisor_book: f64,
    pub w_partner_share: f64,
    pub w_email_engage: f64,
    pub w_unsubscribe: f64,
    pub w_fatigue_drop: f64,
    pub diversity_floor: f64,
    pub diversity_decay: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RankedScore {
    pub raw_value: f64,
    pub positive_value: f64,
    pub negative_penalty: f64,
    pub diversity_multiplier: f64,
    pub final_score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct HeavyRankerScorer {
    pub weights: ActionWeights,
}

fn sanitize_finite(v: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

fn sanitize_prob(p: f64) -> f64 {
    if p.is_finite() {
        p.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn sanitize_non_neg(v: f64) -> f64 {
    if v.is_finite() {
        v.max(0.0)
    } else {
        0.0
    }
}

fn sanitize_penalty_weight(v: f64) -> f64 {
    if v.is_finite() {
        v.abs()
    } else {
        0.0
    }
}

impl HeavyRankerScorer {
    pub fn new(weights: ActionWeights) -> Self {
        Self {
            weights: ActionWeights {
                w_purchase: sanitize_non_neg(weights.w_purchase),
                w_advisor_book: sanitize_non_neg(weights.w_advisor_book),
                w_partner_share: sanitize_non_neg(weights.w_partner_share),
                w_email_engage: sanitize_non_neg(weights.w_email_engage),
                w_unsubscribe: sanitize_penalty_weight(weights.w_unsubscribe),
                w_fatigue_drop: sanitize_penalty_weight(weights.w_fatigue_drop),
                diversity_floor: sanitize_prob(weights.diversity_floor),
                diversity_decay: sanitize_prob(weights.diversity_decay),
            },
        }
    }

    /// Exponential repeat-exposure attenuation bounded within `[diversity_floor, 1.0]`.
    pub fn diversity_multiplier(&self, repeat_exposures: u32) -> f64 {
        if repeat_exposures == 0 {
            return 1.0;
        }
        let floor = sanitize_prob(self.weights.diversity_floor);
        let decay = sanitize_prob(self.weights.diversity_decay);
        let decayed = decay.powf(f64::from(repeat_exposures));
        if !decayed.is_finite() {
            return floor;
        }
        (floor + (1.0 - floor) * decayed).clamp(floor, 1.0)
    }

    /// Computes multi-action expected value minus negative penalties, attenuated on repeat exposure.
    /// Repeat-exposure decay attenuates positive value only so repeated exposures never inflate negative scores.
    pub fn score(&self, probs: &ActionProbs, repeat_exposures: u32) -> RankedScore {
        let p_purchase = sanitize_prob(probs.p_purchase);
        let p_advisor_book = sanitize_prob(probs.p_advisor_book);
        let p_partner_share = sanitize_prob(probs.p_partner_share);
        let p_email_engage = sanitize_prob(probs.p_email_engage);
        let p_unsubscribe = sanitize_prob(probs.p_unsubscribe);
        let p_fatigue_drop = sanitize_prob(probs.p_fatigue_drop);

        let w_purchase = sanitize_non_neg(self.weights.w_purchase);
        let w_advisor_book = sanitize_non_neg(self.weights.w_advisor_book);
        let w_partner_share = sanitize_non_neg(self.weights.w_partner_share);
        let w_email_engage = sanitize_non_neg(self.weights.w_email_engage);
        let w_unsubscribe = sanitize_penalty_weight(self.weights.w_unsubscribe);
        let w_fatigue_drop = sanitize_penalty_weight(self.weights.w_fatigue_drop);

        let pos_raw = p_purchase * w_purchase
            + p_advisor_book * w_advisor_book
            + p_partner_share * w_partner_share
            + p_email_engage * w_email_engage;
        let positive_value = sanitize_non_neg(pos_raw);
        let neg_raw = p_unsubscribe * w_unsubscribe + p_fatigue_drop * w_fatigue_drop;
        let negative_penalty = sanitize_non_neg(neg_raw);
        let raw_value = sanitize_finite(positive_value - negative_penalty);
        let diversity_multiplier = self.diversity_multiplier(repeat_exposures);
        let scaled = if raw_value > 0.0 {
            raw_value * diversity_multiplier
        } else {
            raw_value
        };
        let final_score = sanitize_finite(scaled);

        RankedScore {
            raw_value,
            positive_value,
            negative_penalty,
            diversity_multiplier,
            final_score,
        }
    }

    /// Greedily re-ranks `(original_idx, base_score, group_key)` tuples with group diversity decay.
    pub fn rerank_by_group(&self, items: &[(usize, f64, &str)]) -> Vec<usize> {
        let n = items.len();
        if n == 0 {
            return Vec::new();
        }

        let mut chosen = vec![false; n];
        let mut group_counts: BTreeMap<&str, u32> = BTreeMap::new();
        let mut ordered = Vec::with_capacity(n);

        for _ in 0..n {
            let mut best: Option<(usize, usize, f64, &str)> = None;

            for (slot, &(orig_idx, raw_score, group_key)) in items.iter().enumerate() {
                if chosen.get(slot).copied().unwrap_or(true) {
                    continue;
                }
                let base_score = sanitize_finite(raw_score);
                let seen_count = group_counts.get(group_key).copied().unwrap_or(0);
                let adjusted = if base_score > 0.0 {
                    sanitize_finite(base_score * self.diversity_multiplier(seen_count))
                } else {
                    base_score
                };

                let is_better = if let Some((_, best_orig_idx, best_score, _)) = best {
                    match adjusted.total_cmp(&best_score) {
                        Ordering::Greater => true,
                        Ordering::Equal => orig_idx < best_orig_idx,
                        Ordering::Less => false,
                    }
                } else {
                    true
                };
                if is_better {
                    best = Some((slot, orig_idx, adjusted, group_key));
                }
            }

            let Some((best_slot, best_orig_idx, _, best_group)) = best else {
                break;
            };
            if let Some(flag) = chosen.get_mut(best_slot) {
                *flag = true;
            }
            let entry = group_counts.entry(best_group).or_insert(0);
            *entry = entry.saturating_add(1);
            ordered.push(best_orig_idx);
        }

        ordered
    }

    /// Computes context-aware score with uncertainty penalty and recency freshness attenuation.
    /// Freshness attenuation applies only when post-uncertainty score is positive so negative penalties are never softened by age.
    pub fn score_with_context(
        &self,
        probs: &ActionProbs,
        repeat_exposures: u32,
        age_hours: f64,
        half_life_hours: f64,
        purchase_prob_std: f64,
        risk_aversion: f64,
    ) -> UncertaintyRankedScore {
        let base = self.score(probs, repeat_exposures);
        let freshness = freshness_multiplier(age_hours, half_life_hours, 0.55);
        let uncertainty_penalty = sanitize_non_neg(
            sanitize_non_neg(purchase_prob_std)
                * sanitize_non_neg(self.weights.w_purchase)
                * sanitize_non_neg(risk_aversion),
        );
        let post_uncertainty = sanitize_finite(base.final_score - uncertainty_penalty);
        let adjusted_raw = if post_uncertainty > 0.0 {
            post_uncertainty * freshness
        } else {
            post_uncertainty
        };

        UncertaintyRankedScore {
            base,
            freshness,
            uncertainty_penalty,
            risk_adjusted_score: sanitize_finite(adjusted_raw),
        }
    }

    /// Greedily re-ranks `(original_idx, base_score, primary_key, secondary_key)` tuples
    /// applying primary diversity decay and secondary axis decay simultaneously.
    pub fn rerank_multi_axis(
        &self,
        items: &[(usize, f64, &str, &str)],
        secondary_decay: f64,
        secondary_floor: f64,
    ) -> Vec<usize> {
        let n = items.len();
        if n == 0 {
            return Vec::new();
        }

        let sec_decay = if secondary_decay.is_finite() {
            secondary_decay.clamp(0.05, 1.0)
        } else {
            1.0
        };
        let sec_floor = if secondary_floor.is_finite() {
            secondary_floor.clamp(0.05, 1.0)
        } else {
            1.0
        };
        let sec_mult = |seen: u32| -> f64 {
            if seen == 0 {
                return 1.0;
            }
            let decayed = sec_decay.powf(f64::from(seen));
            if !decayed.is_finite() {
                return sec_floor;
            }
            (sec_floor + (1.0 - sec_floor) * decayed).clamp(sec_floor, 1.0)
        };

        let mut chosen = vec![false; n];
        let mut primary_counts: BTreeMap<&str, u32> = BTreeMap::new();
        let mut secondary_counts: BTreeMap<&str, u32> = BTreeMap::new();
        let mut ordered = Vec::with_capacity(n);

        for _ in 0..n {
            let mut best: Option<(usize, usize, f64, &str, &str)> = None;

            for (slot, &(orig_idx, raw_score, primary_key, secondary_key)) in
                items.iter().enumerate()
            {
                if chosen.get(slot).copied().unwrap_or(true) {
                    continue;
                }
                let base_score = sanitize_finite(raw_score);
                let primary_seen = primary_counts.get(primary_key).copied().unwrap_or(0);
                let secondary_seen = secondary_counts.get(secondary_key).copied().unwrap_or(0);
                let adjusted = if base_score > 0.0 {
                    let combined_mult =
                        self.diversity_multiplier(primary_seen) * sec_mult(secondary_seen);
                    sanitize_finite(base_score * combined_mult)
                } else {
                    base_score
                };

                let is_better = if let Some((_, best_orig_idx, best_score, _, _)) = best {
                    match adjusted.total_cmp(&best_score) {
                        Ordering::Greater => true,
                        Ordering::Equal => orig_idx < best_orig_idx,
                        Ordering::Less => false,
                    }
                } else {
                    true
                };
                if is_better {
                    best = Some((slot, orig_idx, adjusted, primary_key, secondary_key));
                }
            }

            let Some((best_slot, best_orig_idx, _, best_primary, best_secondary)) = best else {
                break;
            };
            if let Some(flag) = chosen.get_mut(best_slot) {
                *flag = true;
            }
            let p_entry = primary_counts.entry(best_primary).or_insert(0);
            *p_entry = p_entry.saturating_add(1);
            let s_entry = secondary_counts.entry(best_secondary).or_insert(0);
            *s_entry = s_entry.saturating_add(1);
            ordered.push(best_orig_idx);
        }

        ordered
    }
}

/// Exponential recency decay bounded within `[sanitize_prob(floor), 1.0]`.
pub fn freshness_multiplier(age_hours: f64, half_life_hours: f64, floor: f64) -> f64 {
    if !age_hours.is_finite() || age_hours <= 0.0 {
        return 1.0;
    }
    if !half_life_hours.is_finite() || half_life_hours <= 0.0 {
        return 1.0;
    }
    let safe_floor = sanitize_prob(floor);
    let raw = 0.5_f64.powf(age_hours / half_life_hours);
    if !raw.is_finite() {
        return safe_floor;
    }
    (safe_floor + (1.0 - safe_floor) * raw).clamp(safe_floor, 1.0)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UncertaintyRankedScore {
    pub base: RankedScore,
    pub freshness: f64,
    pub uncertainty_penalty: f64,
    pub risk_adjusted_score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeOptionDist {
    pub option_prob: f64,
    pub positive_rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeCandidate {
    pub key: String,
    pub options: Vec<ProbeOptionDist>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeRanking {
    pub key: String,
    pub info_gain_bits: f64,
    pub prior_entropy_bits: f64,
    pub expected_posterior_entropy_bits: f64,
}

/// Binary Shannon entropy in bits (`0.0` at `<= 0`, `>= 1`, or non-finite inputs; peak `1.0` at `0.5`).
pub fn binary_entropy_bits(p: f64) -> f64 {
    if !p.is_finite() || p <= 0.0 || p >= 1.0 {
        return 0.0;
    }
    let q = 1.0 - p;
    let h = -(p * p.log2() + q * q.log2());
    if h.is_finite() {
        h.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// Ranks probe candidates descending by Shannon information gain in bits (`key` ascending tie-break).
pub fn rank_probes_by_info_gain(candidates: &[ProbeCandidate]) -> Vec<ProbeRanking> {
    let mut rankings: Vec<ProbeRanking> = candidates
        .iter()
        .map(|candidate| {
            let max_w = candidate
                .options
                .iter()
                .map(|opt| sanitize_non_neg(opt.option_prob))
                .fold(0.0_f64, f64::max);

            if max_w <= 0.0 || !max_w.is_finite() {
                return ProbeRanking {
                    key: candidate.key.clone(),
                    info_gain_bits: 0.0,
                    prior_entropy_bits: 0.0,
                    expected_posterior_entropy_bits: 0.0,
                };
            }

            let scaled_sum: f64 = candidate
                .options
                .iter()
                .map(|opt| sanitize_non_neg(opt.option_prob) / max_w)
                .sum();

            if scaled_sum <= 0.0 || !scaled_sum.is_finite() {
                return ProbeRanking {
                    key: candidate.key.clone(),
                    info_gain_bits: 0.0,
                    prior_entropy_bits: 0.0,
                    expected_posterior_entropy_bits: 0.0,
                };
            }

            let mut active_options = 0_usize;
            let mut total_weight = 0.0_f64;
            let mut prior_rate = 0.0_f64;
            let mut expected_post = 0.0_f64;

            for opt in &candidate.options {
                let raw_weight = sanitize_non_neg(opt.option_prob);
                if raw_weight <= 0.0 {
                    continue;
                }
                active_options += 1;
                total_weight += raw_weight;
                let weight = raw_weight / max_w;
                let prob = weight / scaled_sum;
                let rate = sanitize_prob(opt.positive_rate);
                prior_rate += prob * rate;
                expected_post += prob * binary_entropy_bits(rate);
            }

            let prior_entropy_bits = binary_entropy_bits(prior_rate);
            let expected_posterior_entropy_bits = sanitize_prob(expected_post);
            let raw_gain = prior_entropy_bits - expected_posterior_entropy_bits;
            // Apply finite-sample Miller-Madow bias correction when weights represent empirical
            // counts (`total_weight > 1.0`); normalized probability simplexes represent exact
            // population distributions with zero finite-sample bias.
            let has_counts = total_weight > 1.0 + 1e-9 && total_weight.is_finite();
            let mm_bias = if active_options > 1 && has_counts {
                let denom = 2.0 * total_weight * std::f64::consts::LN_2;
                let penalty = (active_options.saturating_sub(1) as f64) / denom;
                sanitize_non_neg(penalty)
            } else {
                0.0
            };
            let info_gain_bits = if raw_gain.is_finite() {
                (raw_gain - mm_bias).max(0.0)
            } else {
                0.0
            };

            ProbeRanking {
                key: candidate.key.clone(),
                info_gain_bits,
                prior_entropy_bits,
                expected_posterior_entropy_bits,
            }
        })
        .collect();

    crate::stable_sort(&mut rankings, &|a, b| {
        b.info_gain_bits
            .total_cmp(&a.info_gain_bits)
            .then_with(|| a.key.cmp(&b.key))
    });

    rankings
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiProbeCandidate {
    pub key: String,
    pub median_seconds: f64,
    pub survival_rate: f64,
    pub options: Vec<ProbeOptionDist>,
    pub margin_spread_cents: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiProbeRanking {
    pub key: String,
    pub info_gain_bits: f64,
    pub expected_voi_cents: f64,
    pub voi_cents_per_min: f64,
    pub drop_adjusted_signal: f64,
}

/// Ranks probe candidates descending by drop-adjusted Value-of-Information per minute (`voi_cents_per_min`),
/// tie-breaking by `drop_adjusted_signal` descending then `key` ascending.
pub fn rank_probes_by_voi(candidates: &[VoiProbeCandidate]) -> Vec<VoiProbeRanking> {
    if candidates.is_empty() {
        return Vec::new();
    }

    let probe_candidates: Vec<ProbeCandidate> = candidates
        .iter()
        .map(|c| ProbeCandidate {
            key: c.key.clone(),
            options: c.options.clone(),
        })
        .collect();
    let info_rankings = rank_probes_by_info_gain(&probe_candidates);
    let info_by_key: BTreeMap<&str, f64> = info_rankings
        .iter()
        .map(|r| (r.key.as_str(), r.info_gain_bits))
        .collect();

    let mut rankings: Vec<VoiProbeRanking> = candidates
        .iter()
        .map(|c| {
            let info_gain_bits = info_by_key.get(c.key.as_str()).copied().unwrap_or(0.0);
            let surv = sanitize_prob(c.survival_rate);
            let spread = sanitize_non_neg(c.margin_spread_cents);
            let minutes = (sanitize_non_neg(c.median_seconds) / 60.0).max(0.05);
            let drop_adjusted_signal = sanitize_non_neg(info_gain_bits * surv);
            let expected_voi_cents = sanitize_non_neg(drop_adjusted_signal * spread);
            let voi_cents_per_min = sanitize_non_neg(expected_voi_cents / minutes);

            VoiProbeRanking {
                key: c.key.clone(),
                info_gain_bits,
                expected_voi_cents,
                voi_cents_per_min,
                drop_adjusted_signal,
            }
        })
        .collect();

    for i in 1..rankings.len() {
        let mut j = i;
        while j > 0 {
            let (Some(prev), Some(curr)) = (rankings.get(j - 1), rankings.get(j)) else {
                break;
            };
            let cmp = curr
                .voi_cents_per_min
                .total_cmp(&prev.voi_cents_per_min)
                .then_with(|| {
                    curr.drop_adjusted_signal
                        .total_cmp(&prev.drop_adjusted_signal)
                })
                .then_with(|| prev.key.cmp(&curr.key));
            if cmp != Ordering::Greater {
                break;
            }
            rankings.swap(j - 1, j);
            j -= 1;
        }
    }

    rankings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx_eq(a: f64, b: f64, eps: f64) -> bool {
        (a - b).abs() <= eps
    }

    fn base_weights() -> ActionWeights {
        ActionWeights {
            w_purchase: 1_500.0,
            w_advisor_book: 800.0,
            w_partner_share: 400.0,
            w_email_engage: 120.0,
            w_unsubscribe: 250.0,
            w_fatigue_drop: 180.0,
            diversity_floor: 0.45,
            diversity_decay: 0.78,
        }
    }

    fn base_probs() -> ActionProbs {
        ActionProbs {
            p_purchase: 0.25,
            p_advisor_book: 0.15,
            p_partner_share: 0.10,
            p_email_engage: 0.40,
            p_unsubscribe: 0.05,
            p_fatigue_drop: 0.08,
        }
    }

    #[test]
    fn heavy_ranker_monotonicity_across_positive_and_negative_actions() {
        let scorer = HeavyRankerScorer::new(base_weights());
        let p0 = base_probs();
        let s0 = scorer.score(&p0, 0);

        assert!(approx_eq(s0.diversity_multiplier, 1.0, 1e-12));
        let expected_raw = s0.positive_value - s0.negative_penalty;
        assert!(approx_eq(s0.raw_value, expected_raw, 1e-12));
        assert!(approx_eq(s0.final_score, s0.raw_value, 1e-12));

        let mut higher_buy = p0;
        higher_buy.p_purchase = 0.45;
        let s_buy = scorer.score(&higher_buy, 0);
        assert!(s_buy.positive_value > s0.positive_value);
        assert!(s_buy.final_score > s0.final_score);

        let mut higher_share = p0;
        higher_share.p_partner_share = 0.35;
        let s_share = scorer.score(&higher_share, 0);
        assert!(s_share.final_score > s0.final_score);

        let mut higher_unsub = p0;
        higher_unsub.p_unsubscribe = 0.40;
        let s_unsub = scorer.score(&higher_unsub, 0);
        assert!(s_unsub.negative_penalty > s0.negative_penalty);
        assert!(s_unsub.final_score < s0.final_score);

        let mut higher_fatigue = p0;
        higher_fatigue.p_fatigue_drop = 0.50;
        let s_fatigue = scorer.score(&higher_fatigue, 0);
        assert!(s_fatigue.negative_penalty > s0.negative_penalty);
        assert!(s_fatigue.final_score < s0.final_score);

        let mut signed_w = base_weights();
        signed_w.w_unsubscribe = -250.0;
        signed_w.w_fatigue_drop = -180.0;
        let signed_scorer = HeavyRankerScorer::new(signed_w);
        let s_signed = signed_scorer.score(&p0, 0);
        assert!(approx_eq(s_signed.final_score, s0.final_score, 1e-12));
    }

    #[test]
    fn heavy_ranker_diversity_decay_bounds_and_negative_safety() {
        let scorer = HeavyRankerScorer::new(base_weights());
        let probs = base_probs();

        let m0 = scorer.diversity_multiplier(0);
        let m1 = scorer.diversity_multiplier(1);
        let m2 = scorer.diversity_multiplier(2);
        let m10 = scorer.diversity_multiplier(10);
        let m_max = scorer.diversity_multiplier(u32::MAX);

        assert!(approx_eq(m0, 1.0, 1e-12));
        assert!(m1 < m0 && m1 > 0.45);
        assert!(m2 < m1 && m2 > 0.45);
        assert!(m10 < m2 && m10 >= 0.45);
        assert!(approx_eq(m_max, 0.45, 1e-12));

        let s0 = scorer.score(&probs, 0);
        let s1 = scorer.score(&probs, 1);
        let s5 = scorer.score(&probs, 5);
        assert!(s0.final_score > s1.final_score);
        assert!(s1.final_score > s5.final_score);
        let expected_s1 = s1.raw_value * s1.diversity_multiplier;
        assert!(approx_eq(s1.final_score, expected_s1, 1e-12));

        let mut floor_one = base_weights();
        floor_one.diversity_floor = 1.0;
        let no_decay = HeavyRankerScorer::new(floor_one);
        assert!(approx_eq(no_decay.diversity_multiplier(12), 1.0, 1e-12));

        let toxic = ActionProbs {
            p_purchase: 0.01,
            p_advisor_book: 0.0,
            p_partner_share: 0.0,
            p_email_engage: 0.0,
            p_unsubscribe: 0.90,
            p_fatigue_drop: 0.80,
        };
        let toxic_fresh = scorer.score(&toxic, 0);
        let toxic_repeat = scorer.score(&toxic, 4);
        assert!(toxic_fresh.raw_value < 0.0);
        assert!(toxic_repeat.final_score <= toxic_fresh.final_score);
    }

    #[test]
    fn heavy_ranker_sanitizes_nan_inf_and_out_of_range_values() {
        let bad_weights = ActionWeights {
            w_purchase: f64::NAN,
            w_advisor_book: f64::INFINITY,
            w_partner_share: -50.0,
            w_email_engage: 100.0,
            w_unsubscribe: f64::NEG_INFINITY,
            w_fatigue_drop: f64::NAN,
            diversity_floor: 2.5,
            diversity_decay: f64::NAN,
        };
        let scorer = HeavyRankerScorer::new(bad_weights);
        let bad_probs = ActionProbs {
            p_purchase: f64::NAN,
            p_advisor_book: f64::INFINITY,
            p_partner_share: -0.4,
            p_email_engage: 1.7,
            p_unsubscribe: f64::NEG_INFINITY,
            p_fatigue_drop: 3.0,
        };
        let scored = scorer.score(&bad_probs, 3);
        assert!(scored.raw_value.is_finite());
        assert!(scored.positive_value.is_finite());
        assert!(scored.negative_penalty.is_finite());
        assert!(scored.diversity_multiplier.is_finite());
        assert!(scored.final_score.is_finite());
        assert!((0.0..=1.0).contains(&scored.diversity_multiplier));
        assert!(approx_eq(scored.positive_value, 100.0, 1e-12));

        let direct = HeavyRankerScorer {
            weights: bad_weights,
        };
        let direct_scored = direct.score(&bad_probs, 2);
        assert!(direct_scored.final_score.is_finite());
        assert!((0.0..=1.0).contains(&direct_scored.diversity_multiplier));
    }

    #[test]
    fn binary_entropy_bounds_peak_and_symmetry() {
        assert!(approx_eq(binary_entropy_bits(0.5), 1.0, 1e-12));
        assert!(approx_eq(binary_entropy_bits(0.0), 0.0, 1e-15));
        assert!(approx_eq(binary_entropy_bits(1.0), 0.0, 1e-15));
        assert!(approx_eq(binary_entropy_bits(-0.2), 0.0, 1e-15));
        assert!(approx_eq(binary_entropy_bits(1.2), 0.0, 1e-15));
        assert!(approx_eq(binary_entropy_bits(f64::NAN), 0.0, 1e-15));
        assert!(approx_eq(binary_entropy_bits(f64::INFINITY), 0.0, 1e-15));
        let h_neg_inf = binary_entropy_bits(f64::NEG_INFINITY);
        assert!(approx_eq(h_neg_inf, 0.0, 1e-15));
        let h_quarter = binary_entropy_bits(0.25);
        assert!(approx_eq(h_quarter, 0.811_278_124_459_132_8, 1e-12));
        let h_low = binary_entropy_bits(0.2);
        let h_high = binary_entropy_bits(0.8);
        assert!(approx_eq(h_low, h_high, 1e-12));
    }

    #[test]
    fn rank_probes_by_info_gain_orders_separators_and_handles_edge_cases() {
        assert!(rank_probes_by_info_gain(&[]).is_empty());

        let candidates = [
            ProbeCandidate {
                key: "zeta_flat".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.3,
                    },
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.3,
                    },
                ],
            },
            ProbeCandidate {
                key: "perfect".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: 25.0,
                        positive_rate: 0.0,
                    },
                    ProbeOptionDist {
                        option_prob: 25.0,
                        positive_rate: 1.0,
                    },
                ],
            },
            ProbeCandidate {
                key: "partial".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.4,
                        positive_rate: 0.1,
                    },
                    ProbeOptionDist {
                        option_prob: 0.6,
                        positive_rate: 0.7,
                    },
                ],
            },
            ProbeCandidate {
                key: "alpha_flat".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: f64::NAN,
                        positive_rate: 0.9,
                    },
                    ProbeOptionDist {
                        option_prob: -1.0,
                        positive_rate: 0.1,
                    },
                ],
            },
        ];

        let ranked = rank_probes_by_info_gain(&candidates);
        assert_eq!(ranked.len(), 4);

        let keys: Vec<&str> = ranked.iter().map(|r| r.key.as_str()).collect();
        assert_eq!(keys, ["perfect", "partial", "alpha_flat", "zeta_flat"]);

        for row in &ranked {
            assert!(row.info_gain_bits.is_finite());
            assert!(row.info_gain_bits >= 0.0);
            assert!(row.prior_entropy_bits.is_finite());
            assert!(row.expected_posterior_entropy_bits.is_finite());
        }

        if let Some(first) = ranked.first() {
            assert!(approx_eq(first.prior_entropy_bits, 1.0, 1e-12));
            let post = first.expected_posterior_entropy_bits;
            assert!(approx_eq(post, 0.0, 1e-12));
            let expected_gain = 1.0 - 1.0 / (2.0 * 50.0 * std::f64::consts::LN_2);
            assert!(approx_eq(first.info_gain_bits, expected_gain, 1e-12));
        }
        if let Some(second) = ranked.get(1) {
            assert!(second.info_gain_bits > 0.25 && second.info_gain_bits < 1.0);
        }
        if let Some(third) = ranked.get(2) {
            assert!(approx_eq(third.info_gain_bits, 0.0, 1e-15));
        }
        if let Some(fourth) = ranked.get(3) {
            assert!(approx_eq(fourth.info_gain_bits, 0.0, 1e-15));
        }
    }

    #[test]
    fn rank_probes_miller_madow_shrinks_sparse_noise_and_preserves_high_n_signal() {
        let candidates = [
            ProbeCandidate {
                key: "sparse_noise".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: 5.0,
                        positive_rate: 0.15,
                    },
                    ProbeOptionDist {
                        option_prob: 5.0,
                        positive_rate: 0.25,
                    },
                    ProbeOptionDist {
                        option_prob: 5.0,
                        positive_rate: 0.20,
                    },
                    ProbeOptionDist {
                        option_prob: 5.0,
                        positive_rate: 0.30,
                    },
                ],
            },
            ProbeCandidate {
                key: "strong_high_n".to_string(),
                options: vec![
                    ProbeOptionDist {
                        option_prob: 200.0,
                        positive_rate: 0.52,
                    },
                    ProbeOptionDist {
                        option_prob: 240.0,
                        positive_rate: 0.24,
                    },
                    ProbeOptionDist {
                        option_prob: 200.0,
                        positive_rate: 0.11,
                    },
                    ProbeOptionDist {
                        option_prob: 160.0,
                        positive_rate: 0.03,
                    },
                ],
            },
        ];

        let ranked = rank_probes_by_info_gain(&candidates);
        assert_eq!(ranked.len(), 2);

        if let Some(top) = ranked.first() {
            assert_eq!(top.key, "strong_high_n");
            let raw_gain = top.prior_entropy_bits - top.expected_posterior_entropy_bits;
            let expected_mm = 3.0 / (2.0 * 800.0 * std::f64::consts::LN_2);
            assert!(top.info_gain_bits > 0.12);
            assert!(approx_eq(top.info_gain_bits, raw_gain - expected_mm, 1e-12));
        }
        if let Some(sparse) = ranked.get(1) {
            assert_eq!(sparse.key, "sparse_noise");
            let raw_gain = sparse.prior_entropy_bits - sparse.expected_posterior_entropy_bits;
            assert!(raw_gain > 0.01);
            assert!(approx_eq(sparse.info_gain_bits, 0.0, 1e-15));
        }
    }

    #[test]
    fn heavy_ranker_rerank_by_group_interleaves_close_scores_and_preserves_dominant_lead() {
        let scorer = HeavyRankerScorer::new(base_weights());
        assert!(scorer.rerank_by_group(&[]).is_empty());

        let close_items = [
            (0, 100.0, "meta"),
            (1, 98.0, "meta"),
            (2, 95.0, "meta"),
            (3, 92.0, "google"),
            (4, 90.0, "referral"),
        ];
        let interleaved = scorer.rerank_by_group(&close_items);
        assert_eq!(interleaved, vec![0, 3, 4, 1, 2]);

        let dominant_items = [(0, 500.0, "meta"), (1, 400.0, "meta"), (2, 100.0, "google")];
        let dominant = scorer.rerank_by_group(&dominant_items);
        assert_eq!(dominant, vec![0, 1, 2]);

        let tie_items = [(7, 50.0, "a"), (2, 50.0, "b"), (4, 50.0, "c")];
        assert_eq!(scorer.rerank_by_group(&tie_items), vec![2, 4, 7]);

        let neg_items = [(0, -10.0, "meta"), (1, -20.0, "meta"), (2, -15.0, "google")];
        assert_eq!(scorer.rerank_by_group(&neg_items), vec![0, 2, 1]);
    }

    #[test]
    fn freshness_multiplier_bounds_and_half_life() {
        assert!(approx_eq(freshness_multiplier(0.0, 24.0, 0.55), 1.0, 1e-12));
        assert!(approx_eq(
            freshness_multiplier(-5.0, 24.0, 0.55),
            1.0,
            1e-12
        ));
        assert!(approx_eq(
            freshness_multiplier(f64::NAN, 24.0, 0.55),
            1.0,
            1e-12
        ));
        assert!(approx_eq(
            freshness_multiplier(f64::INFINITY, 24.0, 0.55),
            1.0,
            1e-12
        ));
        assert!(approx_eq(freshness_multiplier(12.0, 0.0, 0.55), 1.0, 1e-12));
        assert!(approx_eq(
            freshness_multiplier(12.0, f64::NAN, 0.55),
            1.0,
            1e-12
        ));

        let at_half_life = freshness_multiplier(24.0, 24.0, 0.55);
        assert!(approx_eq(at_half_life, 0.775, 1e-12));

        let at_two_half_lives = freshness_multiplier(48.0, 24.0, 0.55);
        assert!(approx_eq(at_two_half_lives, 0.6625, 1e-12));
        assert!(at_two_half_lives < at_half_life);

        let very_old = freshness_multiplier(10_000.0, 24.0, 0.55);
        assert!(very_old >= 0.55);
        assert!(approx_eq(very_old, 0.55, 1e-12));

        assert!(approx_eq(
            freshness_multiplier(24.0, 24.0, -0.5),
            0.5,
            1e-12
        ));
        assert!(approx_eq(freshness_multiplier(24.0, 24.0, 1.5), 1.0, 1e-12));
        assert!(approx_eq(
            freshness_multiplier(24.0, 24.0, f64::NAN),
            0.5,
            1e-12
        ));
    }

    #[test]
    fn score_with_context_applies_uncertainty_and_freshness() {
        let scorer = HeavyRankerScorer::new(base_weights());
        let probs = base_probs();
        let base = scorer.score(&probs, 0);

        let fresh_certain = scorer.score_with_context(&probs, 0, 0.0, 24.0, 0.0, 1.0);
        assert!(approx_eq(fresh_certain.freshness, 1.0, 1e-12));
        assert!(approx_eq(fresh_certain.uncertainty_penalty, 0.0, 1e-12));
        assert!(approx_eq(
            fresh_certain.risk_adjusted_score,
            base.final_score,
            1e-12
        ));

        let uncertain = scorer.score_with_context(&probs, 0, 0.0, 24.0, 0.1, 0.5);
        let expected_penalty = 0.1 * base_weights().w_purchase * 0.5;
        assert!(approx_eq(
            uncertain.uncertainty_penalty,
            expected_penalty,
            1e-12
        ));
        assert!(approx_eq(
            uncertain.risk_adjusted_score,
            base.final_score - expected_penalty,
            1e-12
        ));
        assert!(uncertain.risk_adjusted_score < fresh_certain.risk_adjusted_score);

        let aged_uncertain = scorer.score_with_context(&probs, 0, 24.0, 24.0, 0.1, 0.5);
        assert!(approx_eq(aged_uncertain.freshness, 0.775, 1e-12));
        assert!(approx_eq(
            aged_uncertain.risk_adjusted_score,
            (base.final_score - expected_penalty) * 0.775,
            1e-12
        ));
        assert!(aged_uncertain.risk_adjusted_score < uncertain.risk_adjusted_score);

        let high_uncertainty_neg = scorer.score_with_context(&probs, 0, 48.0, 24.0, 0.8, 1.0);
        let neg_post = base.final_score - 0.8 * base_weights().w_purchase;
        assert!(neg_post < 0.0);
        assert!(approx_eq(
            high_uncertainty_neg.risk_adjusted_score,
            neg_post,
            1e-12
        ));

        let bad_ctx = scorer.score_with_context(&probs, 1, f64::NAN, -10.0, f64::INFINITY, -2.0);
        assert!(bad_ctx.freshness.is_finite());
        assert!(bad_ctx.uncertainty_penalty.is_finite());
        assert!(bad_ctx.risk_adjusted_score.is_finite());
    }

    #[test]
    fn rerank_multi_axis_balances_primary_and_secondary_axes() {
        let scorer = HeavyRankerScorer::new(base_weights());
        assert!(scorer.rerank_multi_axis(&[], 0.8, 0.5).is_empty());

        let items = [
            (0, 100.0, "meta", "apnea"),
            (1, 96.0, "meta", "snore"),
            (2, 95.0, "google", "apnea"),
            (3, 90.0, "referral", "insomnia"),
        ];
        let ordered = scorer.rerank_multi_axis(&items, 0.80, 0.50);
        assert_eq!(ordered, vec![0, 3, 2, 1]);

        let dominant = [
            (0, 500.0, "meta", "apnea"),
            (1, 400.0, "meta", "apnea"),
            (2, 100.0, "google", "snore"),
        ];
        assert_eq!(
            scorer.rerank_multi_axis(&dominant, 0.80, 0.50),
            vec![0, 1, 2]
        );

        let ties = [
            (8, 50.0, "a", "x"),
            (2, 50.0, "b", "y"),
            (5, 50.0, "c", "z"),
        ];
        assert_eq!(scorer.rerank_multi_axis(&ties, 0.80, 0.50), vec![2, 5, 8]);

        let neg_and_nan = [
            (0, -10.0, "meta", "apnea"),
            (1, -20.0, "meta", "apnea"),
            (2, -15.0, "google", "snore"),
        ];
        assert_eq!(
            scorer.rerank_multi_axis(&neg_and_nan, f64::NAN, f64::INFINITY),
            vec![0, 2, 1]
        );
    }

    #[test]
    fn rank_probes_by_voi_penalizes_slow_high_drop_and_orders_fast_informative() {
        assert!(rank_probes_by_voi(&[]).is_empty());

        let candidates = [
            VoiProbeCandidate {
                key: "slow_high_drop".to_string(),
                median_seconds: 180.0,
                survival_rate: 0.20,
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.0,
                    },
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 1.0,
                    },
                ],
                margin_spread_cents: 5_000.0,
            },
            VoiProbeCandidate {
                key: "fast_informative".to_string(),
                median_seconds: 6.0,
                survival_rate: 0.95,
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.4,
                        positive_rate: 0.1,
                    },
                    ProbeOptionDist {
                        option_prob: 0.6,
                        positive_rate: 0.7,
                    },
                ],
                margin_spread_cents: 5_000.0,
            },
            VoiProbeCandidate {
                key: "flat_zero".to_string(),
                median_seconds: 0.0,
                survival_rate: 1.0,
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.3,
                    },
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.3,
                    },
                ],
                margin_spread_cents: 5_000.0,
            },
        ];

        let ranked = rank_probes_by_voi(&candidates);
        assert_eq!(ranked.len(), 3);

        let keys: Vec<&str> = ranked.iter().map(|r| r.key.as_str()).collect();
        assert_eq!(keys, ["fast_informative", "slow_high_drop", "flat_zero"]);

        if let Some(fast) = ranked.first() {
            assert!(fast.info_gain_bits > 0.25);
            assert!(approx_eq(
                fast.drop_adjusted_signal,
                fast.info_gain_bits * 0.95,
                1e-12
            ));
            assert!(approx_eq(
                fast.expected_voi_cents,
                fast.drop_adjusted_signal * 5_000.0,
                1e-9
            ));
            assert!(approx_eq(
                fast.voi_cents_per_min,
                fast.expected_voi_cents / 0.1,
                1e-9
            ));
        }

        if let Some(slow) = ranked.get(1) {
            assert!(approx_eq(slow.info_gain_bits, 1.0, 1e-12));
            assert!(approx_eq(slow.drop_adjusted_signal, 0.20, 1e-12));
            assert!(approx_eq(slow.expected_voi_cents, 1_000.0, 1e-9));
            assert!(approx_eq(slow.voi_cents_per_min, 1_000.0 / 3.0, 1e-9));
        }

        if let Some(flat) = ranked.get(2) {
            assert!(approx_eq(flat.voi_cents_per_min, 0.0, 1e-15));
        }

        let tie_candidates = [
            VoiProbeCandidate {
                key: "zeta".to_string(),
                median_seconds: 1.0,
                survival_rate: 1.0,
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.0,
                    },
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 1.0,
                    },
                ],
                margin_spread_cents: 100.0,
            },
            VoiProbeCandidate {
                key: "alpha".to_string(),
                median_seconds: 2.0,
                survival_rate: 1.0,
                options: vec![
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 0.0,
                    },
                    ProbeOptionDist {
                        option_prob: 0.5,
                        positive_rate: 1.0,
                    },
                ],
                margin_spread_cents: 100.0,
            },
        ];
        let tie_ranked = rank_probes_by_voi(&tie_candidates);
        let tie_keys: Vec<&str> = tie_ranked.iter().map(|r| r.key.as_str()).collect();
        assert_eq!(tie_keys, ["alpha", "zeta"]);
    }
}
