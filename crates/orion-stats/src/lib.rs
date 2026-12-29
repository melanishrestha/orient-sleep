pub mod analysis;
pub mod bandit;
pub mod hot_leads;
pub mod simulator;

pub use analysis::{
    compute_team_report, AdAttributionRow, ArmMetrics, BanditComparison, ElasticitySegment,
    FunnelDropoff, HotLeadRow, IntentSignalRow, LeadReasonChip, OffPolicyEstimate, OffPolicyEval,
    PolicyPoint, PriceTierMetrics, RecordEvent, RecordExposure, RecordOffer, RecordOrder,
    RecordVisit, SrmReport, StageCount, StepDropoffRow, TeamKpis, TeamReport, DROP_IDLE_MS,
    ONE_DAY_MS, SEVEN_DAYS_MS,
};
pub use bandit::{
    assign_discount, assign_discount_for_context, policy_allocation_summary, prior_for_discount,
    refit_from_observations, thompson_win_probabilities, AssignmentDecision, BanditPolicy, BetaArm,
    OfferObservation, PolicySegmentAllocation, SegmentKey, PRIOR_ALPHA, PRIOR_BETA,
};
pub use hot_leads::{
    score_hot_leads, train_hot_lead_model, HotLeadModel, ADVISOR_CALL_VALUE_CENTS,
    SYSTEM_MARGIN_RATE, UNSUB_PENALTY_CENTS,
};
pub use simulator::{
    append_synthetic_batch, generate_synthetic_dataset, SyntheticDataset, SYSTEM_PRICE_CENTS,
};

use rand::Rng;
use serde::{Deserialize, Serialize};

pub(crate) const SEED_PROPENSITY_SALT: u64 = 0x51A7_C0DE_2026_1229;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WilsonInterval {
    pub k: usize,
    pub n: usize,
    pub rate: f64,
    pub low: f64,
    pub high: f64,
}

/// 95% Wilson score confidence interval (well-behaved at k=0 and k=n).
/// Returns `None` for empty samples (`n == 0`) or impossible counts (`k > n`).
pub fn wilson_95(k: usize, n: usize) -> Option<WilsonInterval> {
    if n == 0 || k > n {
        return None;
    }
    let z = 1.95996398454_f64;
    let z2 = z * z;
    let nf = n as f64;
    let kf = k as f64;
    let p = (kf / nf).clamp(0.0, 1.0);
    let denom = nf + z2;
    let mid = (kf + z2 / 2.0) / denom;
    let half = z * (nf * p * (1.0 - p) + z2 / 4.0).max(0.0).sqrt() / denom;
    let low = (mid - half).clamp(0.0, p);
    let high = (mid + half).clamp(p, 1.0);
    Some(WilsonInterval {
        k,
        n,
        rate: p,
        low,
        high,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SrmCheck {
    pub chi_square: f64,
    pub p_value: f64,
    pub passed: bool,
    pub observed: Vec<usize>,
    pub expected_ratios: Vec<f64>,
}

/// Chi-square Sample Ratio Mismatch check (df = k - 1).
/// Flags silent randomization bugs or bot skew when p < 0.01.
pub fn srm_chi_square(observed: &[usize], expected_ratios: &[f64]) -> SrmCheck {
    let total: usize = observed.iter().sum();
    let invalid_ratios = expected_ratios.iter().any(|r| !r.is_finite() || *r < 0.0);
    let ratio_sum: f64 = expected_ratios.iter().sum();
    if total < 20
        || observed.len() != expected_ratios.len()
        || observed.len() < 2
        || invalid_ratios
        || !ratio_sum.is_finite()
        || ratio_sum <= 0.0
    {
        return SrmCheck {
            chi_square: 0.0,
            p_value: 1.0,
            passed: true,
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
    }
    let mut chi2 = 0.0;
    for (&obs, &r) in observed.iter().zip(expected_ratios.iter()) {
        let exp = (total as f64) * (r / ratio_sum);
        if exp > 0.0 {
            let diff = (obs as f64) - exp;
            chi2 += (diff * diff) / exp;
        } else if obs > 0 {
            return SrmCheck {
                chi_square: f64::MAX,
                p_value: 0.0,
                passed: false,
                observed: observed.to_vec(),
                expected_ratios: expected_ratios.to_vec(),
            };
        }
    }
    if !chi2.is_finite() || chi2 < 0.0 {
        return SrmCheck {
            chi_square: if chi2.is_sign_positive() {
                f64::MAX
            } else {
                0.0
            },
            p_value: if chi2.is_sign_positive() { 0.0 } else { 1.0 },
            passed: !chi2.is_sign_positive(),
            observed: observed.to_vec(),
            expected_ratios: expected_ratios.to_vec(),
        };
    }
    let df = observed.len() - 1;
    let raw_p = match df {
        1 => erfc_approx((chi2 / 2.0).sqrt()),
        2 => (-chi2 / 2.0).exp(),
        _ => {
            // Wilson-Hilferty cube-root normal approximation for df >= 3
            let k = df as f64;
            let z = ((chi2 / k).cbrt() - (1.0 - 2.0 / (9.0 * k))) / (2.0 / (9.0 * k)).sqrt();
            0.5 * erfc_approx(z / std::f64::consts::SQRT_2)
        }
    };
    let p_value = if raw_p.is_finite() {
        raw_p.clamp(0.0, 1.0)
    } else {
        0.0
    };
    SrmCheck {
        chi_square: chi2,
        p_value,
        passed: p_value >= 0.01,
        observed: observed.to_vec(),
        expected_ratios: expected_ratios.to_vec(),
    }
}

pub(crate) fn erfc_approx(x: f64) -> f64 {
    // Abramowitz & Stegun 7.1.26 approximation (max error ~1.5e-7)
    let t = 1.0 / (1.0 + 0.3275911 * x.abs());
    let poly = t
        * (0.254829592
            + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
    let res = poly * (-x * x).exp();
    if x >= 0.0 {
        res
    } else {
        2.0 - res
    }
}

fn sanitize_gamma_shape(shape: f64) -> f64 {
    if shape.is_finite() && shape > 0.0 {
        shape.clamp(0.1, 100_000.0)
    } else {
        1.0
    }
}

pub(crate) fn sample_gamma<R: Rng>(rng: &mut R, shape: f64) -> f64 {
    // Marsaglia & Tsang method for Gamma(shape, 1)
    let shape = sanitize_gamma_shape(shape);
    if shape < 1.0 {
        let u: f64 = rng.gen::<f64>().max(1e-12);
        return sample_gamma(rng, shape + 1.0) * u.powf(1.0 / shape);
    }
    let d = shape - 1.0 / 3.0;
    let c = 1.0 / (9.0 * d).sqrt();
    loop {
        let (x, v) = loop {
            let z = sample_standard_normal(rng);
            let v = 1.0 + c * z;
            if v > 0.0 {
                break (z, v * v * v);
            }
        };
        let u: f64 = rng.gen::<f64>().max(1e-12);
        if u < 1.0 - 0.0331 * x.powi(4) {
            return d * v;
        }
        if u.ln() < 0.5 * x * x + d * (1.0 - v + v.ln()) {
            return d * v;
        }
    }
}

pub(crate) fn sample_standard_normal<R: Rng>(rng: &mut R) -> f64 {
    let u1: f64 = rng.gen::<f64>().max(1e-12);
    let u2: f64 = rng.gen::<f64>();
    (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
}

pub(crate) fn sample_beta<R: Rng>(rng: &mut R, alpha: f64, beta: f64) -> f64 {
    let x = sample_gamma(rng, alpha);
    let y = sample_gamma(rng, beta);
    let denom = (x + y).max(1e-12);
    (x / denom).clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::StdRng;
    use rand::SeedableRng;
    use std::collections::BTreeMap;

    const TEST_NOW_MS: i64 = 1_767_000_000_000;

    #[test]
    fn wilson_bounds_valid_at_extremes() {
        let zero = wilson_95(0, 20).unwrap();
        assert_eq!(zero.low, 0.0);
        assert!(zero.high > 0.0 && zero.high < 0.25);

        let full = wilson_95(20, 20).unwrap();
        assert_eq!(full.high, 1.0);
        assert!(full.low > 0.75);
    }

    #[test]
    fn srm_detects_skew_and_passes_balanced() {
        let balanced = srm_chi_square(&[305, 695], &[0.30, 0.70]);
        assert!(balanced.passed);

        let broken = srm_chi_square(&[180, 820], &[0.30, 0.70]);
        assert!(!broken.passed);

        let balanced_3 = srm_chi_square(&[102, 97, 101], &[1.0, 1.0, 1.0]);
        assert!(balanced_3.passed);

        let broken_3 = srm_chi_square(&[160, 70, 70], &[1.0, 1.0, 1.0]);
        assert!(!broken_3.passed);
    }

    #[test]
    fn stochastic_policy_maintains_random_holdout() {
        let mut rng = StdRng::seed_from_u64(42);
        let posteriors = vec![
            BetaArm {
                discount_cents: 300,
                alpha: 10.0,
                beta: 40.0,
            },
            BetaArm {
                discount_cents: 600,
                alpha: 18.0,
                beta: 32.0,
            },
            BetaArm {
                discount_cents: 1000,
                alpha: 20.0,
                beta: 30.0,
            },
        ];
        let mut random_count = 0;
        for _ in 0..1000 {
            let d = assign_discount(&mut rng, &posteriors, "v1");
            assert!(d.propensity_score > 0.0 && d.propensity_score <= 1.0);
            if d.arm == "random_holdout" {
                random_count += 1;
            }
        }
        assert!(random_count > 240 && random_count < 360);
    }

    #[test]
    fn ethical_pricing_ignores_clinical_symptoms() {
        // Fix commercial features (q3, q5, q6, q7) and sweep all 64 clinical combinations (q1, q2, q4).
        let mut base = BTreeMap::new();
        base.insert(2, 1); // q3_partner
        base.insert(4, 1); // q5_tried
        base.insert(5, 0); // q6_barrier
        base.insert(6, 0); // q7_readiness

        let expected = SegmentKey::from_answers(&base);
        for q1 in 0..4 {
            for q2 in 0..4 {
                for q4 in 0..4 {
                    let mut ans = base.clone();
                    ans.insert(0, q1);
                    ans.insert(1, q2);
                    ans.insert(3, q4);
                    assert_eq!(
                        SegmentKey::from_answers(&ans),
                        expected,
                        "Clinical answers (q1={}, q2={}, q4={}) must never alter pricing segment",
                        q1,
                        q2,
                        q4
                    );
                }
            }
        }
    }

    #[test]
    fn bandit_refitting_shifts_toward_higher_profit_discount_arms() {
        let mut obs = Vec::new();
        // Segment 1: HighIntentLowFriction -> $3 converts 32% ($3.52 EV), $6 converts 34% ($2.72 EV), $10 converts 36% ($1.44 EV)
        for i in 0..200 {
            obs.push(OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 300,
                converted_7d: i < 64,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 600,
                converted_7d: i < 68,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 1000,
                converted_7d: i < 72,
            });
        }
        // Segment 2: PriceSensitiveReady -> $3 converts 4% ($0.44), $6 converts 9% ($0.72), $10 converts 30% ($1.20 EV)
        for i in 0..200 {
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 300,
                converted_7d: i < 8,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 600,
                converted_7d: i < 18,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 1000,
                converted_7d: i < 60,
            });
        }
        // Segment 3: ModerateIntentInvested -> $3 converts 10% ($1.10), $6 converts 23% ($1.84 EV), $10 converts 26% ($1.04)
        for i in 0..200 {
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 300,
                converted_7d: i < 20,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 600,
                converted_7d: i < 46,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 1000,
                converted_7d: i < 52,
            });
        }

        let policy = refit_from_observations(&obs, "v2-refit");
        let summary = policy_allocation_summary(&policy);

        let find_seg = |s: SegmentKey| {
            summary
                .iter()
                .find(|row| row.segment == s)
                .expect("segment present")
        };

        let sure = find_seg(SegmentKey::HighIntentLowFriction);
        assert_eq!(sure.winning_discount_cents, 300);
        assert!(*sure.arm_win_probabilities.get(&300).unwrap() > 0.70);

        let price_sens = find_seg(SegmentKey::PriceSensitiveReady);
        assert_eq!(price_sens.winning_discount_cents, 1000);
        assert!(*price_sens.arm_win_probabilities.get(&1000).unwrap() > 0.70);

        let mid = find_seg(SegmentKey::ModerateIntentInvested);
        assert_eq!(mid.winning_discount_cents, 600);
        assert!(*mid.arm_win_probabilities.get(&600).unwrap() > 0.70);
    }

    #[test]
    fn synthetic_dataset_passes_srm_and_catches_artificial_skew() {
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026);
        let report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );

        assert!(
            report.srm.arm_split.passed,
            "Arm split SRM should pass: {:?}",
            report.srm.arm_split
        );
        assert!(
            report.srm.random_price_split.passed,
            "Random price split SRM should pass: {:?}",
            report.srm.random_price_split
        );

        // Now inject an artificial randomization bug into random_holdout (skewing $10 off heavily)
        let mut broken_offers = ds.offers.clone();
        for o in &mut broken_offers {
            if o.arm == "random_holdout" && o.discount_cents == 300 {
                o.discount_cents = 1000;
            }
        }
        let broken_report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &broken_offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        assert!(
            !broken_report.srm.random_price_split.passed,
            "SRM must catch artificial price skew"
        );
    }

    #[test]
    fn deconfounder_ranks_high_intent_and_flags_confounding() {
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026);
        let report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );

        // Must cover all 7 questions + all 4 Q2 adaptive branches = 40 answer rows
        assert_eq!(report.intent_leaderboard.len(), 40);

        let find_tag = |tag: &str| {
            report
                .intent_leaderboard
                .iter()
                .find(|r| r.short_tag == tag)
                .unwrap_or_else(|| panic!("Missing intent row for tag '{}'", tag))
        };

        let ready = find_tag("This week");
        let curious = find_tag("Researching");
        let zero_friction = find_tag("No barrier");
        let price_pause = find_tag("Price / ROI");
        let wearable = find_tag("Wearable owner");
        let nothing_yet = find_tag("Nothing yet");
        let couple = find_tag("Opposite-temp couple");

        // High-intent signals strictly beat low-intent signals in de-confounded rate & lift
        assert!(
            ready.deconfounded_rate > curious.deconfounded_rate + 0.15,
            "Ready this week ({:.3}) should strongly beat Just curious ({:.3})",
            ready.deconfounded_rate,
            curious.deconfounded_rate
        );
        assert!(ready.lift_pp > 8.0 && ready.ci_low_pp > 0.0);
        assert!(curious.lift_pp < -8.0 && curious.ci_high_pp < 0.0);
        assert!(zero_friction.deconfounded_rate > price_pause.deconfounded_rate + 0.10);
        assert!(wearable.deconfounded_rate > nothing_yet.deconfounded_rate + 0.08);
        assert!(couple.lift_pp > 0.0);

        // Naive rate on Price / ROI pause is inflated by $10 bandit discounting, triggering naive_misleading
        assert!(
            price_pause.naive_rate > price_pause.deconfounded_rate + 0.02,
            "Price / ROI pause naive ({:.3}) should be inflated vs deconfounded ({:.3})",
            price_pause.naive_rate,
            price_pause.deconfounded_rate
        );
        assert!(
            price_pause.naive_misleading && price_pause.misleading_reason.is_some(),
            "Price / ROI pause should be explicitly flagged as naive_misleading"
        );
        let any_misleading = report
            .intent_leaderboard
            .iter()
            .any(|r| r.naive_misleading && r.misleading_reason.is_some());
        assert!(
            any_misleading,
            "Expected at least one confounded row flagged with naive_misleading=true"
        );
    }

    #[test]
    fn simulator_produces_rich_hot_leads_policy_history_branch_dropoff_and_ad_attribution() {
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026);
        let report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );

        // KPIs & Bandit positive lift
        assert_eq!(report.kpis.total_visits, 3600);
        assert!(report.kpis.quiz_completed > 1500);
        assert!(report.kpis.mature_offers > 1000);
        assert!(
            report.kpis.bandit_lift_cents > 0.0,
            "Bandit should beat uniform random holdout on net contribution/claimant (got {:.2}¢)",
            report.kpis.bandit_lift_cents
        );

        // Policy history (Day 1 -> Day 30 = 5 snapshots)
        assert_eq!(report.bandit_comparison.policy_history.len(), 5);
        assert_eq!(report.bandit_comparison.price_tiers.len(), 3);
        assert_eq!(report.bandit_comparison.elasticity_segments.len(), 5);

        // Branch-aware funnel drop-off: 10 rows (Q1 + 4 Q2 branches + Q3..Q7)
        assert_eq!(report.funnel_dropoff.stages.len(), 6);
        assert_eq!(report.funnel_dropoff.steps.len(), 10);
        let q2_rows: Vec<&StepDropoffRow> = report
            .funnel_dropoff
            .steps
            .iter()
            .filter(|s| s.step_index == 1)
            .collect();
        assert_eq!(q2_rows.len(), 4);
        for row in q2_rows {
            assert!(
                row.shown > 0,
                "Branch {} should have shown > 0",
                row.branch_key
            );
            assert!(row.answered > 0);
            assert!(
                row.bypassed > 0,
                "Branch {} should track bypassed attempts",
                row.branch_key
            );
            assert!(row.median_latency_ms > 0);
        }

        // Ad attribution: all 5 ad links present with distinct intent indices
        assert_eq!(report.ad_attribution.len(), 5);
        let find_ad = |ad_id: &str| {
            report
                .ad_attribution
                .iter()
                .find(|a| a.ad_id == ad_id)
                .unwrap_or_else(|| panic!("Missing ad {}", ad_id))
        };
        let google = find_ad("search-hsat-01");
        let youtube = find_ad("review-01");
        let tiktok = find_ad("creator-03");
        assert!(
            google.intent_index > tiktok.intent_index + 30.0,
            "Google intent ({:.1}) should dramatically exceed TikTok ({:.1})",
            google.intent_index,
            tiktok.intent_index
        );
        assert!(youtube.intent_index > tiktok.intent_index + 30.0);
        assert!(google.simulated_advisor_calls > 0);
        assert!(google.simulated_system_orders > 0);
        assert!(google.simulated_system_rev_cents > 0);

        // Today's Hot Leads: rich immediately (~12..35 leads, strictly sorted descending)
        assert!(
            report.hot_leads.len() >= 10,
            "Expected rich Hot Leads from today, got {}",
            report.hot_leads.len()
        );
        for w in report.hot_leads.windows(2) {
            assert!(w[0].buy_probability >= w[1].buy_probability);
        }
        assert!(!report.hot_leads[0].reasons.is_empty());
    }

    #[test]
    fn append_synthetic_batch_grows_data_and_refits_bandit() {
        let mut ds = generate_synthetic_dataset(TEST_NOW_MS, 2000, 99);
        let initial_visits = ds.visits.len();
        let initial_history = ds.policy_history.len();

        let new_pt = append_synthetic_batch(&mut ds, TEST_NOW_MS, 500);
        assert_eq!(ds.visits.len(), initial_visits + 500);
        assert_eq!(ds.policy_history.len(), initial_history + 1);
        assert!(new_pt.mature_observations > 0);
        assert_eq!(ds.current_policy.policy_version, new_pt.policy_version);
    }

    #[test]
    fn off_policy_ips_snips_and_multi_action_ltv_are_well_formed() {
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026);
        let report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );

        let ope = &report.bandit_comparison.off_policy_eval;
        assert!(ope.mature_observations > 1000);
        assert_eq!(ope.policies.len(), 4);
        let keys: Vec<&str> = ope.policies.iter().map(|p| p.policy_key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["always_300", "always_600", "always_1000", "current_bandit"]
        );

        for p in &ope.policies {
            assert!(p.ips_ev_cents.is_finite());
            assert!(p.ips_ci_low_cents.is_finite() && p.ips_ci_high_cents.is_finite());
            assert!(p.ips_ci_low_cents <= p.ips_ev_cents && p.ips_ev_cents <= p.ips_ci_high_cents);
            assert!(p.snips_ev_cents.is_finite());
            assert!(p.snips_ci_low_cents.is_finite() && p.snips_ci_high_cents.is_finite());
            assert!(
                p.snips_ci_low_cents <= p.snips_ev_cents
                    && p.snips_ev_cents <= p.snips_ci_high_cents
            );
            assert!(p.effective_sample_size > 0.0 && p.effective_sample_size.is_finite());
            assert!(p.matched_observations > 0);
            assert!(p.mean_weight > 0.0 && p.max_weight >= p.mean_weight);
            assert!(p.lift_vs_best_static_cents.is_finite());
        }

        let bandit_ope = ope
            .policies
            .iter()
            .find(|p| p.policy_key == "current_bandit")
            .unwrap();
        assert!(
            bandit_ope.snips_ev_cents > ope.best_static_snips_cents,
            "Cross-fitted bandit SNIPS ({:.2}¢) should beat best static policy {} ({:.2}¢)",
            bandit_ope.snips_ev_cents,
            ope.best_static_policy_key,
            ope.best_static_snips_cents
        );

        // X-style Multi-Action EV on every hot lead must be finite and non-negative.
        assert!(!report.hot_leads.is_empty());
        for lead in &report.hot_leads {
            assert!(
                lead.expected_ltv_cents.is_finite() && lead.expected_ltv_cents >= 0.0,
                "invalid expected_ltv_cents={} for {}",
                lead.expected_ltv_cents,
                lead.email
            );
            assert!(lead.buy_probability >= 0.01 && lead.buy_probability <= 0.99);
            assert!(!lead.reasons.is_empty());
        }
        // Higher buy_probability leads yield meaningfully higher expected LTV than lower ones.
        let top = &report.hot_leads[0];
        let bottom = report.hot_leads.last().unwrap();
        if top.buy_probability > bottom.buy_probability + 0.10 {
            assert!(
                top.expected_ltv_cents > bottom.expected_ltv_cents,
                "top EV ({:.1}¢) should exceed bottom EV ({:.1}¢)",
                top.expected_ltv_cents,
                bottom.expected_ltv_cents
            );
        }
    }

    #[test]
    fn property_fuzz_10000_wilson_srm_bandit_and_ethical_invariance() {
        let mut state: u64 = 0x2026_1229_DEAD_BEEF;
        let mut next_u64 = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };

        // 1. 10,000-iteration Wilson bound fuzz (including k=0, k=n, k>n, n=0, huge n).
        for iter in 0..10_000_usize {
            let r1 = next_u64();
            let r2 = next_u64();
            let (k, n) = match iter % 10 {
                0 => (0, (r1 as usize % 5000)),
                1 => {
                    let n = (r1 as usize % 5000).max(1);
                    (n, n)
                }
                2 => {
                    let n = r1 as usize % 1000;
                    (n.saturating_add(1 + (r2 as usize % 50)), n)
                }
                3 => {
                    let n = usize::MAX / (1 + (r1 as usize % 1024));
                    let k = r2 as usize % n.max(1);
                    (k, n)
                }
                _ => {
                    let n = (r1 as usize % 100_000).max(1);
                    let k = r2 as usize % (n + 1);
                    (k, n)
                }
            };
            match wilson_95(k, n) {
                None => assert!(n == 0 || k > n),
                Some(w) => {
                    assert!(k <= n && n > 0);
                    assert!(w.rate.is_finite() && w.low.is_finite() && w.high.is_finite());
                    assert!(
                        0.0 <= w.low && w.low <= w.rate && w.rate <= w.high && w.high <= 1.0,
                        "wilson_95({k},{n}) violated ordering: {w:?}"
                    );
                }
            }
        }

        // 2. 10,000-iteration SRM chi-square fuzz (including mixed zero/degenerate ratios and df = 1..6).
        for _ in 0..10_000_usize {
            let r = next_u64();
            let len = (r as usize % 6) + 1;
            let mut obs = Vec::with_capacity(len);
            let mut ratios = Vec::with_capacity(len);
            for _ in 0..len {
                let rr = next_u64();
                obs.push((rr as usize) % 2500);
                let ratio = match rr % 17 {
                    0 => 0.0,
                    1 => -1.0,
                    2 => f64::NAN,
                    3 => f64::INFINITY,
                    _ => ((rr >> 12) % 100 + 1) as f64 / 100.0,
                };
                ratios.push(ratio);
            }
            let check = srm_chi_square(&obs, &ratios);
            assert!(check.chi_square.is_finite() && check.chi_square >= 0.0);
            assert!(check.p_value.is_finite() && (0.0..=1.0).contains(&check.p_value));
            assert_eq!(check.passed, check.p_value >= 0.01);
        }
        // Impossible observation under zero expected ratio must fail SRM explicitly.
        let impossible = srm_chi_square(&[25, 0], &[0.0, 1.0]);
        assert!(!impossible.passed && impossible.p_value == 0.0);

        // 3. 10,000-iteration Bandit AI Director fuzz:
        //    - oneshot protection (never selects underwater discount even when offered huge fake alpha!)
        //    - propensity invariant (0.0 < propensity_score <= 1.0, finite)
        //    - ethical pricing invariance across randomized clinical symptom perturbations
        //    - pity timer (10% internal explore floor + 30% holdout prevents arm starvation)
        let mut rng = StdRng::seed_from_u64(0xBADC_0FFE_2026);
        let mut tier_counts = BTreeMap::new();
        for &d in &orion_core::DISCOUNT_TIERS_CENTS {
            tier_counts.insert(d, 0_usize);
        }

        for iter in 0..10_000_usize {
            let r = next_u64();
            let mut posteriors = vec![
                BetaArm {
                    discount_cents: 300,
                    alpha: ((r & 0xFF) as f64) * 0.5 + 0.1,
                    beta: (((r >> 8) & 0xFF) as f64) * 0.5 + 0.1,
                },
                BetaArm {
                    discount_cents: 600,
                    alpha: (((r >> 16) & 0xFF) as f64) * 0.5 + 0.1,
                    beta: (((r >> 24) & 0xFF) as f64) * 0.5 + 0.1,
                },
                BetaArm {
                    discount_cents: 1000,
                    alpha: (((r >> 32) & 0xFF) as f64) * 0.5 + 0.1,
                    beta: (((r >> 40) & 0xFF) as f64) * 0.5 + 0.1,
                },
            ];
            // Inject adversarial underwater arms & malformed posteriors periodically.
            if iter % 5 == 0 {
                posteriors.push(BetaArm {
                    discount_cents: 1500,
                    alpha: 10_000.0,
                    beta: 1.0,
                });
                posteriors.push(BetaArm {
                    discount_cents: 2200,
                    alpha: 50_000.0,
                    beta: 1.0,
                });
            }
            if iter % 25 == 0 {
                posteriors[0].alpha = f64::NAN;
                posteriors[1].beta = f64::INFINITY;
                posteriors[2].alpha = -10.0;
            }
            if iter % 50 == 0 {
                posteriors = vec![BetaArm {
                    discount_cents: 1800,
                    alpha: 999.0,
                    beta: 1.0,
                }];
            }

            let d = assign_discount(&mut rng, &posteriors, "fuzz-v1");
            assert!(
                orion_core::is_valid_discount_tier(d.discount_cents),
                "oneshot protection violated at iter={iter}: {:?}",
                d
            );
            assert!(
                d.propensity_score.is_finite()
                    && d.propensity_score > 0.0
                    && d.propensity_score <= 1.0,
                "propensity violated at iter={iter}: {:?}",
                d
            );
            *tier_counts.entry(d.discount_cents).or_insert(0) += 1;

            // Ethical pricing invariance across random clinical symptoms (q1, q2, q4).
            let q3 = ((r >> 4) % 4) as usize;
            let q5 = ((r >> 6) % 4) as usize;
            let q6 = ((r >> 10) % 4) as usize;
            let q7 = ((r >> 14) % 4) as usize;
            let mut a1 = BTreeMap::new();
            a1.insert(0, (r % 4) as usize);
            a1.insert(1, ((r >> 2) % 4) as usize);
            a1.insert(2, q3);
            a1.insert(3, ((r >> 18) % 4) as usize);
            a1.insert(4, q5);
            a1.insert(5, q6);
            a1.insert(6, q7);

            let r2 = next_u64();
            let mut a2 = a1.clone();
            a2.insert(0, (r2 % 4) as usize);
            a2.insert(1, ((r2 >> 2) % 4) as usize);
            a2.insert(3, ((r2 >> 4) % 4) as usize);
            assert_eq!(SegmentKey::from_answers(&a1), SegmentKey::from_answers(&a2));
        }

        // Verify extreme posterior convergence still never starves any arm (pity timer + 30% holdout).
        let extreme_posteriors = vec![
            BetaArm {
                discount_cents: 300,
                alpha: 5000.0,
                beta: 1.0,
            },
            BetaArm {
                discount_cents: 600,
                alpha: 1.0,
                beta: 5000.0,
            },
            BetaArm {
                discount_cents: 1000,
                alpha: 1.0,
                beta: 5000.0,
            },
        ];
        let mut extreme_counts = BTreeMap::new();
        for &d in &orion_core::DISCOUNT_TIERS_CENTS {
            extreme_counts.insert(d, 0_usize);
        }
        for _ in 0..10_000_usize {
            let d = assign_discount(&mut rng, &extreme_posteriors, "extreme-v1");
            assert!(orion_core::is_valid_discount_tier(d.discount_cents));
            assert!(d.propensity_score > 0.0 && d.propensity_score <= 1.0);
            *extreme_counts.entry(d.discount_cents).or_insert(0) += 1;
        }
        // Theoretical floor per non-winning arm = 0.30*(1/3) + 0.70*0.10*(1/3) = 12.33% (~1233/10000).
        for (&tier, &cnt) in &extreme_counts {
            assert!(
                cnt >= 1000,
                "pity timer failed: tier {tier} starved with only {cnt}/10000 draws"
            );
        }
        for (&tier, &cnt) in &tier_counts {
            assert!(
                cnt >= 1000,
                "fuzz tier {tier} unexpectedly starved with only {cnt}/10000 draws"
            );
        }
    }

    #[test]
    fn hot_leads_blocks_all_unsub_variants_and_isolates_synthetic_scope() {
        let model = HotLeadModel::prior_fallback();
        let make_offer = |id: &str, person: &str, synth: bool, reminder_status: &str| RecordOffer {
            offer_id: id.into(),
            attempt_id: format!("att-{id}"),
            visit_id: format!("vis-{id}"),
            person_id: person.into(),
            email: format!("{person}@example.com"),
            offer_code: format!("CODE-{id}"),
            arm: "random_holdout".into(),
            discount_cents: 600,
            list_price_cents: 2500,
            final_price_cents: 1900,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".into(),
            segment_key: SegmentKey::ModerateIntentInvested,
            answers: BTreeMap::new(),
            offered_at: TEST_NOW_MS - 3_600_000,
            reminder_opt_in: true,
            unsubscribed: false,
            reminder_status: reminder_status.into(),
            is_retake_return: false,
            is_synthetic: synth,
        };
        let offers = vec![
            make_offer("keep", "p-keep", false, "opted_in"),
            make_offer("unsub-ev", "p-unsub-ev", false, "opted_in"),
            make_offer("complained", "p-complained", false, "opted_in"),
            make_offer("status", "p-status", false, "unsubscribed"),
        ];
        // Synthetic order/complaint with matching IDs must NOT suppress real `p-keep`!
        let orders = vec![RecordOrder {
            order_id: "syn-ord".into(),
            offer_id: "keep".into(),
            person_id: "p-keep".into(),
            visit_id: "vis-keep".into(),
            offer_code: "CODE-keep".into(),
            list_price_cents: 2500,
            discount_cents: 600,
            net_paid_cents: 1900,
            cogs_cents: 1100,
            ordered_at: TEST_NOW_MS - 1_800_000,
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: true,
        }];
        let events = vec![
            RecordEvent {
                event_id: "e1".into(),
                person_id: Some("p-unsub-ev".into()),
                visit_id: None,
                offer_id: None,
                event_type: "unsubscribed".into(),
                occurred_at: TEST_NOW_MS - 1_200_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "e2".into(),
                person_id: None,
                visit_id: None,
                offer_id: Some("complained".into()),
                event_type: "email_complained".into(),
                occurred_at: TEST_NOW_MS - 1_200_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "e3".into(),
                person_id: Some("p-keep".into()),
                visit_id: None,
                offer_id: Some("keep".into()),
                event_type: "unsubscribe".into(),
                occurred_at: TEST_NOW_MS - 1_200_000,
                is_synthetic: true,
            },
        ];

        let leads = score_hot_leads(TEST_NOW_MS, &[], &offers, &orders, &events, &model);
        assert_eq!(leads.len(), 1);
        assert_eq!(leads[0].person_id, "p-keep");
        assert!(leads[0].expected_ltv_cents.is_finite() && leads[0].expected_ltv_cents > 0.0);
    }

    #[test]
    fn bh_fdr_and_doubly_robust_invariants() {
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026_1229);
        let report = compute_team_report(
            "synthetic",
            TEST_NOW_MS,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        assert_eq!(
            report.kpis.mature_offers + report.kpis.immature_offers,
            report.kpis.total_offers
        );
        // Verify BH-FDR bounds on all 40 intent rows & at least one true signal passes q <= 0.05.
        let mut sig_count = 0usize;
        for row in &report.intent_leaderboard {
            assert!((0.0..=1.0).contains(&row.p_value));
            assert!((0.0..=1.0).contains(&row.fdr_q_value));
            assert!(
                row.fdr_q_value + 1e-12 >= row.p_value,
                "BH q-value ({}) must be >= raw p-value ({})",
                row.fdr_q_value,
                row.p_value
            );
            if row.fdr_significant {
                assert!(row.fdr_q_value <= 0.05 && row.mature_random_n >= 15);
                sig_count += 1;
            }
        }
        assert!(
            sig_count >= 2,
            "Expected >= 2 BH-FDR significant signals at 3600 visitors, got {sig_count}"
        );

        // Verify Doubly Robust (AIPW) estimates & 95% CIs on all 4 off-policy rows.
        for est in &report.bandit_comparison.off_policy_eval.policies {
            assert!(est.dr_ev_cents.is_finite());
            assert!(est.dr_ci_low_cents <= est.dr_ev_cents + 1e-9);
            assert!(est.dr_ev_cents <= est.dr_ci_high_cents + 1e-9);
            // DR and SNIPS should agree closely on well-populated policies.
            assert!(
                (est.dr_ev_cents - est.snips_ev_cents).abs() < 60.0,
                "DR ({:.1}) diverged too far from SNIPS ({:.1}) on {}",
                est.dr_ev_cents,
                est.snips_ev_cents,
                est.policy_key
            );
        }
    }

    #[test]
    fn exhaustive_ethical_pricing_invariant_all_16384_answer_paths() {
        // Exhaustively prove across ALL 4^7 = 16,384 answer combinations that clinical symptoms
        // (Q1=0, Q2=1, Q4=3) NEVER affect SegmentKey (commercial context Q3=2, Q5=4, Q6=5, Q7=6 only).
        for q3 in 0..4 {
            for q5 in 0..4 {
                for q6 in 0..4 {
                    for q7 in 0..4 {
                        let mut base = BTreeMap::new();
                        base.insert(0, 0);
                        base.insert(1, 0);
                        base.insert(2, q3);
                        base.insert(3, 0);
                        base.insert(4, q5);
                        base.insert(5, q6);
                        base.insert(6, q7);
                        let expected = SegmentKey::from_answers(&base);
                        for q1 in 0..4 {
                            for q2 in 0..4 {
                                for q4 in 0..4 {
                                    let mut alt = base.clone();
                                    alt.insert(0, q1);
                                    alt.insert(1, q2);
                                    alt.insert(3, q4);
                                    assert_eq!(SegmentKey::from_answers(&alt), expected);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn regression_realtime_kpis_bounced_leads_checkout_dedup_and_zero_sample_elasticity() {
        // Day-1 immature real order must appear in total_orders/revenue while mature_offers stays 0,
        // checkout_started across visit_id + order.offer_id must NOT double-count,
        // email_bounced must be suppressed from hot_leads, and 0-sample elasticity recommends 0.
        let now = TEST_NOW_MS;
        let mut ans = BTreeMap::new();
        for s in 0..7 {
            ans.insert(s, 0);
        }
        let visits = vec![
            RecordVisit {
                visit_id: "att_buy".into(),
                visitor_id: "vis_buy".into(),
                started_at: now - 3_600_000,
                utm_source: Some("Google".into()),
                utm_medium: None,
                utm_campaign: Some("c1".into()),
                utm_content: None,
                ad_id: Some("a1".into()),
                referrer: None,
                is_synthetic: false,
            },
            RecordVisit {
                visit_id: "att_bounced".into(),
                visitor_id: "vis_bounced".into(),
                started_at: now - 1_800_000,
                utm_source: Some("Instagram".into()),
                utm_medium: None,
                utm_campaign: None,
                utm_content: None,
                ad_id: None,
                referrer: None,
                is_synthetic: false,
            },
            RecordVisit {
                visit_id: "att_hot".into(),
                visitor_id: "vis_hot".into(),
                started_at: now - 1_200_000,
                utm_source: Some("YouTube".into()),
                utm_medium: None,
                utm_campaign: None,
                utm_content: None,
                ad_id: None,
                referrer: None,
                is_synthetic: false,
            },
        ];
        let mk_offer =
            |id: &str, att: &str, pid: &str, email: &str, arm: &str, disc: i64| RecordOffer {
                offer_id: id.into(),
                attempt_id: att.into(),
                visit_id: att.into(),
                person_id: pid.into(),
                email: email.into(),
                offer_code: format!("CODE-{id}"),
                arm: arm.into(),
                discount_cents: disc,
                list_price_cents: 2500,
                final_price_cents: 2500 - disc,
                propensity_score: 0.3333,
                policy_version: "v1".into(),
                segment_key: SegmentKey::from_answers(&ans),
                answers: ans.clone(),
                offered_at: now - 600_000,
                reminder_opt_in: true,
                unsubscribed: false,
                reminder_status: "opted_in".into(),
                is_retake_return: false,
                is_synthetic: false,
            };
        let offers = vec![
            mk_offer("off_buy", "att_buy", "per_buy", "buy@x.test", "bandit", 600),
            mk_offer(
                "off_bounced",
                "att_bounced",
                "per_bounced",
                "b@x.test",
                "bandit",
                600,
            ),
            mk_offer(
                "off_hot",
                "att_hot",
                "per_hot",
                "hot@x.test",
                "random_holdout",
                300,
            ),
        ];
        let orders = vec![RecordOrder {
            order_id: "ord_1".into(),
            offer_id: "off_buy".into(),
            person_id: "per_buy".into(),
            visit_id: "att_buy".into(),
            offer_code: "CODE-off_buy".into(),
            list_price_cents: 2500,
            discount_cents: 600,
            net_paid_cents: 1900,
            cogs_cents: 1100,
            ordered_at: now - 300_000,
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: false,
        }];
        let events = vec![
            RecordEvent {
                event_id: "e1".into(),
                person_id: Some("per_buy".into()),
                visit_id: Some("att_buy".into()),
                offer_id: None,
                event_type: "checkout_started".into(),
                occurred_at: now - 400_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "e2".into(),
                person_id: Some("per_bounced".into()),
                visit_id: Some("att_bounced".into()),
                offer_id: None,
                event_type: "email_bounced".into(),
                occurred_at: now - 500_000,
                is_synthetic: false,
            },
        ];

        let report = compute_team_report("real", now, &visits, &[], &offers, &orders, &events, &[]);
        assert_eq!(report.kpis.total_orders, 1);
        assert_eq!(report.kpis.total_net_revenue_cents, 1900);
        assert_eq!(report.kpis.total_net_contribution_cents, 800);
        assert_eq!(report.kpis.mature_offers, 0);
        assert_eq!(report.kpis.immature_offers, 3);
        let co_stage = report
            .funnel_dropoff
            .stages
            .iter()
            .find(|s| s.stage_key == "checkout_started")
            .unwrap();
        assert_eq!(
            co_stage.count, 1,
            "checkout_started must not double-count buyer"
        );
        for seg in &report.bandit_comparison.elasticity_segments {
            assert_eq!(seg.recommended_discount_cents, 0);
        }
        assert_eq!(report.hot_leads.len(), 1);
        assert_eq!(report.hot_leads[0].person_id, "per_hot");
        assert_eq!(report.hot_leads[0].arm, "random_holdout");
        assert_eq!(report.hot_leads[0].source, "youtube");
        assert!(report.hot_leads[0].expected_test_margin_cents <= 1_400.0);
        assert_eq!(report.policy_summary.len(), SegmentKey::all().len());
    }
}
