pub mod analysis;
pub mod bandit;
pub mod hot_leads;
pub mod onboarding;
pub mod proof;
pub mod simulator;

pub use analysis::{
    compute_team_report, AdAttributionRow, ArmMetrics, BackendIntelligenceSummary,
    BanditComparison, DailyPoint, ElasticitySegment, FunnelDropoff, HotLeadRow, IntentSignalRow,
    IsotonicTierAudit, LeadReasonChip, OffPolicyEstimate, OffPolicyEval, PolicyPoint,
    PriceTierMetrics, RecordEvent, RecordExposure, RecordOffer, RecordOrder, RecordVisit,
    SrmReport, StageCount, StepDropoffRow, TeamKpis, TeamReport, DROP_IDLE_MS, ONE_DAY_MS,
    SEVEN_DAYS_MS,
};
pub use bandit::{
    assign_discount, assign_discount_for_context, assign_discount_with_answers,
    policy_allocation_summary, prior_for_discount, refit_from_observations,
    thompson_win_probabilities, AssignmentDecision, BanditPolicy, BetaArm, ContextualPricingModel,
    OfferObservation, PolicySegmentAllocation, SegmentKey, PRIOR_ALPHA, PRIOR_BETA,
};
pub use hot_leads::{
    score_hot_leads, score_hot_leads_with_meta, train_hot_lead_model,
    train_hot_lead_model_with_events, HotLeadModel, LeadUncertaintyMeta, ADVISOR_CALL_VALUE_CENTS,
    SYSTEM_MARGIN_RATE, UNSUB_PENALTY_CENTS,
};
pub use onboarding::{
    compute_onboarding, AnswerChange, CheckoutStart, LandingSource, LandingViews, OnboardingInput,
    OnboardingReport,
};
pub use simulator::{
    append_synthetic_batch, generate_synthetic_dataset, simulate_answer_changes, visitor_timeline,
    SyntheticDataset, SYSTEM_PRICE_CENTS,
};

pub use causal_engine::{
    benjamini_hochberg, erfc_approx, evaluate_media_intelligence, evaluate_policy_cadr,
    pava_isotonic_nondecreasing, sample_beta, sample_gamma, sample_standard_normal,
    sequential_srm_evalue, srm_chi_square, stable_sort, wilson_95, CadrSummary, CalibrationMetrics,
    CheckStatus, ConfidenceSequence, FatigueStatus, LoggedBanditEvent, LogisticModel, MediaAction,
    MediaChannelInput, MediaChannelScore, MediaIntelligenceReport, PromotionDecision,
    SequentialSrm, SparseExample, SrmCheck, SrmPromotionGate, WilsonInterval, PROMOTION_MIN_N,
    SRM_MIN_N,
};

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
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 600,
                converted_7d: i < 68,
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 1000,
                converted_7d: i < 72,
                age_days: None,
                commercial_answers: None,
            });
        }
        // Segment 2: PriceSensitiveReady -> $3 converts 4% ($0.44), $6 converts 9% ($0.72), $10 converts 30% ($1.20 EV)
        for i in 0..200 {
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 300,
                converted_7d: i < 8,
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 600,
                converted_7d: i < 18,
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 1000,
                converted_7d: i < 60,
                age_days: None,
                commercial_answers: None,
            });
        }
        // Segment 3: ModerateIntentInvested -> $3 converts 10% ($1.10), $6 converts 23% ($1.84 EV), $10 converts 26% ($1.04)
        for i in 0..200 {
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 300,
                converted_7d: i < 20,
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 600,
                converted_7d: i < 46,
                age_days: None,
                commercial_answers: None,
            });
            obs.push(OfferObservation {
                segment: SegmentKey::ModerateIntentInvested,
                discount_cents: 1000,
                converted_7d: i < 52,
                age_days: None,
                commercial_answers: None,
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
        // Give mature-only refits time to allocate discounts by segment.
        let ds =
            simulator::generate_synthetic_dataset_with_batches(TEST_NOW_MS, 3600, 2026, &[500; 22]);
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

        assert!(report
            .funnel_dropoff
            .onboarding_summary
            .plain_english_headline
            .contains("observed association with buying"));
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

        // The observed rate and the average bandit discount are both higher.
        assert!(
            price_pause.naive_rate > price_pause.deconfounded_rate + 0.02,
            "Price / ROI pause naive ({:.3}) should be higher than deconfounded ({:.3})",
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

        // Ad attribution: all 6 ad/referral channels present with distinct intent indices
        assert_eq!(report.ad_attribution.len(), 6);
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
            assert!(lead.reasons.iter().all(|r| r.delta_pp >= 1.0));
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
            is_exploration: false,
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
                assert!(row.fdr_q_value <= 0.05 && row.mature_random_n >= SRM_MIN_N);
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
                is_exploration: false,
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

    #[test]
    fn regression_funnel_completion_plus_dropoff_equals_one_for_resolved_steps() {
        let now = TEST_NOW_MS;
        let mk_exp = |att: &str,
                      step: usize,
                      qkey: &str,
                      branch: &str,
                      shown_at: i64,
                      answered_at: Option<i64>| RecordExposure {
            attempt_id: att.into(),
            visit_id: format!("vis-{att}"),
            visitor_id: format!("v-{att}"),
            step_index: step,
            question_key: qkey.into(),
            branch_key: branch.into(),
            shown_at,
            answered_at,
            answer_index: answered_at.map(|_| 0),
            latency_ms: answered_at.map(|ts| ts - shown_at),
            is_synthetic: false,
        };

        // Mix answered, dropped (> DROP_IDLE_MS), and pending (<= DROP_IDLE_MS) exposures
        // to prove dropoff_rate divides by `resolved = answered + dropped` rather than `shown`.
        let exposures = [
            // Q1 core: 2 answered, 1 dropped, 2 pending -> resolved = 3 (completion 2/3, dropoff 1/3)
            mk_exp(
                "a1",
                0,
                "q1_disruption",
                "core",
                now - 5_000_000,
                Some(now - 4_995_000),
            ),
            mk_exp(
                "a2",
                0,
                "q1_disruption",
                "core",
                now - 4_000_000,
                Some(now - 3_996_000),
            ),
            mk_exp(
                "a3",
                0,
                "q1_disruption",
                "core",
                now - DROP_IDLE_MS - 60_000,
                None,
            ),
            mk_exp("a4", 0, "q1_disruption", "core", now - 60_000, None),
            mk_exp("a5", 0, "q1_disruption", "core", now - 30_000, None),
            // Q2 heat_trap: 1 answered, 1 dropped, 1 pending -> resolved = 2 (0.5 + 0.5 = 1.0)
            mk_exp(
                "a1",
                1,
                "q2_heat_trap",
                "heat_trap",
                now - 4_990_000,
                Some(now - 4_986_000),
            ),
            mk_exp(
                "a2",
                1,
                "q2_heat_trap",
                "heat_trap",
                now - DROP_IDLE_MS - 120_000,
                None,
            ),
            mk_exp("a6", 1, "q2_heat_trap", "heat_trap", now - 20_000, None),
            // Q2 wake_3am: pending only -> resolved = 0 (both rates remain 0.0, finite)
            mk_exp("a7", 1, "q2_wake_3am", "wake_3am", now - 10_000, None),
        ];

        let report = compute_team_report("real", now, &[], &exposures, &[], &[], &[], &[]);
        let mut checked_q1 = false;
        let mut checked_heat = false;
        let mut checked_wake = false;

        for row in &report.funnel_dropoff.steps {
            assert_eq!(row.answered + row.dropped + row.pending, row.shown);
            assert!(row.completion_rate.is_finite() && row.dropoff_rate.is_finite());
            let resolved = row.answered + row.dropped;
            if resolved > 0 {
                assert!(
                    (row.completion_rate + row.dropoff_rate - 1.0).abs() < 1e-12,
                    "step {} ({}) completion ({}) + dropoff ({}) must equal 1.0",
                    row.step_index,
                    row.branch_key,
                    row.completion_rate,
                    row.dropoff_rate
                );
                assert!(
                    (row.completion_rate - (row.answered as f64 / resolved as f64)).abs() < 1e-12
                );
                assert!((row.dropoff_rate - (row.dropped as f64 / resolved as f64)).abs() < 1e-12);
            } else {
                assert_eq!(row.completion_rate, 0.0);
                assert_eq!(row.dropoff_rate, 0.0);
            }

            if row.step_index == 0 && row.branch_key == "core" {
                assert_eq!(
                    (row.shown, row.answered, row.dropped, row.pending),
                    (5, 2, 1, 2)
                );
                assert!((row.completion_rate - (2.0 / 3.0)).abs() < 1e-12);
                assert!((row.dropoff_rate - (1.0 / 3.0)).abs() < 1e-12);
                checked_q1 = true;
            } else if row.step_index == 1 && row.branch_key == "heat_trap" {
                assert_eq!(
                    (row.shown, row.answered, row.dropped, row.pending),
                    (3, 1, 1, 1)
                );
                assert!((row.completion_rate - 0.5).abs() < 1e-12);
                assert!((row.dropoff_rate - 0.5).abs() < 1e-12);
                checked_heat = true;
            } else if row.step_index == 1 && row.branch_key == "wake_3am" {
                assert_eq!(
                    (row.shown, row.answered, row.dropped, row.pending),
                    (1, 0, 0, 1)
                );
                assert_eq!(row.completion_rate, 0.0);
                assert_eq!(row.dropoff_rate, 0.0);
                checked_wake = true;
            }
        }
        assert!(checked_q1 && checked_heat && checked_wake);

        // Enforce the invariant across all 10 resolved steps of the 3,600-visitor cohort.
        let ds = generate_synthetic_dataset(now, 3600, 2026);
        let syn_report = compute_team_report(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        assert_eq!(syn_report.funnel_dropoff.steps.len(), 10);
        for row in &syn_report.funnel_dropoff.steps {
            let resolved = row.answered + row.dropped;
            assert!(
                resolved > 0,
                "expected resolved exposures on {}",
                row.question_key
            );
            assert!(
                (row.completion_rate + row.dropoff_rate - 1.0).abs() < 1e-12,
                "synthetic step {} ({}) violated completion + dropoff == 1.0: {} + {}",
                row.step_index,
                row.branch_key,
                row.completion_rate,
                row.dropoff_rate
            );
        }
    }

    #[test]
    fn regression_srm_total_n_and_is_alert_warming_vs_skewed_threshold() {
        // Direct srm_chi_square boundary checks: n=19 is warming (never alerts), n=20 alerts when skewed.
        let warm_arm = srm_chi_square(&[19, 0], &[0.30, 0.70]);
        assert_eq!(warm_arm.total_n, 19);
        assert!(warm_arm.passed);
        assert!(!warm_arm.is_alert);

        let warm_zero_ratio = srm_chi_square(&[19, 0], &[0.0, 1.0]);
        assert_eq!(warm_zero_ratio.total_n, 19);
        assert!(warm_zero_ratio.passed);
        assert!(!warm_zero_ratio.is_alert);

        let skewed_arm = srm_chi_square(&[20, 0], &[0.30, 0.70]);
        assert_eq!(skewed_arm.total_n, 20);
        assert!(!skewed_arm.passed);
        assert!(skewed_arm.is_alert);

        let skewed_price = srm_chi_square(&[20, 0, 0], &[1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0]);
        assert_eq!(skewed_price.total_n, 20);
        assert!(!skewed_price.passed);
        assert!(skewed_price.is_alert);

        let skewed_zero_ratio = srm_chi_square(&[20, 0], &[0.0, 1.0]);
        assert_eq!(skewed_zero_ratio.total_n, 20);
        assert!(!skewed_zero_ratio.passed);
        assert!(skewed_zero_ratio.is_alert);

        let balanced_20 = srm_chi_square(&[6, 14], &[0.30, 0.70]);
        assert_eq!(balanced_20.total_n, 20);
        assert!(balanced_20.passed);
        assert!(!balanced_20.is_alert);

        // End-to-end compute_team_report SRM checks across the n=19 -> n=20 threshold.
        let mk_offer = |idx: usize, arm: &str, discount_cents: i64| RecordOffer {
            offer_id: format!("srm-off-{idx}"),
            attempt_id: format!("srm-att-{idx}"),
            visit_id: format!("srm-vis-{idx}"),
            person_id: format!("srm-per-{idx}"),
            email: format!("srm{idx}@example.com"),
            offer_code: format!("SRM-{idx}"),
            arm: arm.into(),
            discount_cents,
            list_price_cents: 2500,
            final_price_cents: 2500 - discount_cents,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".into(),
            segment_key: SegmentKey::ModerateIntentInvested,
            answers: BTreeMap::new(),
            offered_at: TEST_NOW_MS - 3_600_000,
            reminder_opt_in: true,
            unsubscribed: false,
            reminder_status: "opted_in".into(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        };

        let mut offers: Vec<RecordOffer> = (0..19)
            .map(|i| mk_offer(i, "random_holdout", 300))
            .collect();
        let report_19 = compute_team_report("real", TEST_NOW_MS, &[], &[], &offers, &[], &[], &[]);
        assert_eq!(report_19.srm.arm_split.total_n, 19);
        assert!(report_19.srm.arm_split.passed);
        assert!(!report_19.srm.arm_split.is_alert);
        assert_eq!(report_19.srm.random_price_split.total_n, 19);
        assert!(report_19.srm.random_price_split.passed);
        assert!(!report_19.srm.random_price_split.is_alert);
        assert_eq!(report_19.srm.arm_split.status, CheckStatus::Pending);
        assert_eq!(report_19.srm.arm_split.min_n, SRM_MIN_N);
        assert_eq!(report_19.srm.promotion_gate.total_n, 19);
        assert_eq!(report_19.srm.promotion_gate.min_n, PROMOTION_MIN_N);
        assert_eq!(report_19.srm.promotion_gate.status, CheckStatus::Pending);

        offers.push(mk_offer(19, "random_holdout", 300));
        let report_20 = compute_team_report("real", TEST_NOW_MS, &[], &[], &offers, &[], &[], &[]);
        assert_eq!(report_20.srm.arm_split.total_n, 20);
        assert!(!report_20.srm.arm_split.passed);
        assert!(report_20.srm.arm_split.is_alert);
        assert_eq!(report_20.srm.random_price_split.total_n, 20);
        assert!(!report_20.srm.random_price_split.passed);
        assert!(report_20.srm.random_price_split.is_alert);
        assert_eq!(report_20.srm.arm_split.status, CheckStatus::Failed);
        assert_eq!(report_20.srm.random_price_split.status, CheckStatus::Failed);
        assert_eq!(report_20.srm.promotion_gate.status, CheckStatus::Pending);
        assert_eq!(report_20.proof.randomization, CheckStatus::Failed);
        assert!(report_20.proof.randomization_reason.is_some());

        offers.extend((20..30).map(|i| mk_offer(i, "random_holdout", 300)));
        let report_30 = compute_team_report("real", TEST_NOW_MS, &[], &[], &offers, &[], &[], &[]);
        assert_eq!(report_30.srm.promotion_gate.total_n, 30);
        assert_eq!(report_30.srm.promotion_gate.status, CheckStatus::Failed);

        // Balanced n=20 (6 random_holdout across 3 tiers + 14 bandit): healthy arm split, warming price split.
        let mut balanced_offers = Vec::with_capacity(20);
        for (i, &tier) in [300, 300, 600, 600, 1000, 1000].iter().enumerate() {
            balanced_offers.push(mk_offer(100 + i, "random_holdout", tier));
        }
        for i in 0..14 {
            balanced_offers.push(mk_offer(200 + i, "bandit", 600));
        }
        let report_bal = compute_team_report(
            "real",
            TEST_NOW_MS,
            &[],
            &[],
            &balanced_offers,
            &[],
            &[],
            &[],
        );
        assert_eq!(report_bal.srm.arm_split.total_n, 20);
        assert!(report_bal.srm.arm_split.passed);
        assert!(!report_bal.srm.arm_split.is_alert);
        assert_eq!(report_bal.srm.random_price_split.total_n, 6);
        assert!(report_bal.srm.random_price_split.passed);
        assert!(!report_bal.srm.random_price_split.is_alert);
        assert_eq!(report_bal.srm.arm_split.status, CheckStatus::Passed);
        assert_eq!(
            report_bal.srm.random_price_split.status,
            CheckStatus::Pending
        );
    }

    #[test]
    fn regression_hot_leads_zero_unsub_penalty_when_not_reminder_opt_in() {
        let model = HotLeadModel::prior_fallback();
        assert!(model.unsub_rate > 0.0);

        let mk_offer = |id: &str, person: &str, reminder_opt_in: bool| RecordOffer {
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
            reminder_opt_in,
            unsubscribed: false,
            reminder_status: if reminder_opt_in {
                "opted_in".into()
            } else {
                "none".into()
            },
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        };

        // Pair 1: baseline offers differing ONLY in `reminder_opt_in`.
        // Pair 2: identical pair with `checkout_started` event (verifying `!reminder_opt_in`
        // short-circuits to `p_unsub == 0.0` before the 0.5x engaged-event branch).
        let offers = [
            mk_offer("off-opt-out", "p-opt-out", false),
            mk_offer("off-opt-in", "p-opt-in", true),
            mk_offer("off-ev-opt-out", "p-ev-opt-out", false),
            mk_offer("off-ev-opt-in", "p-ev-opt-in", true),
        ];
        let events = [
            RecordEvent {
                event_id: "ev-co-out".into(),
                person_id: Some("p-ev-opt-out".into()),
                visit_id: Some("vis-off-ev-opt-out".into()),
                offer_id: Some("off-ev-opt-out".into()),
                event_type: "checkout_started".into(),
                occurred_at: TEST_NOW_MS - 1_800_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-co-in".into(),
                person_id: Some("p-ev-opt-in".into()),
                visit_id: Some("vis-off-ev-opt-in".into()),
                offer_id: Some("off-ev-opt-in".into()),
                event_type: "checkout_started".into(),
                occurred_at: TEST_NOW_MS - 1_800_000,
                is_synthetic: false,
            },
        ];

        let leads = score_hot_leads(TEST_NOW_MS, &[], &offers, &[], &events, &model);
        assert_eq!(leads.len(), 4);

        let mut opt_out: Option<&HotLeadRow> = None;
        let mut opt_in: Option<&HotLeadRow> = None;
        let mut ev_opt_out: Option<&HotLeadRow> = None;
        let mut ev_opt_in: Option<&HotLeadRow> = None;
        for lead in &leads {
            match lead.person_id.as_str() {
                "p-opt-out" => opt_out = Some(lead),
                "p-opt-in" => opt_in = Some(lead),
                "p-ev-opt-out" => ev_opt_out = Some(lead),
                "p-ev-opt-in" => ev_opt_in = Some(lead),
                _ => {}
            }
        }

        let net_margin_cents = (1900 - orion_core::ESTIMATED_COGS_CENTS) as f64;
        let system_margin_cents = (SYSTEM_PRICE_CENTS as f64) * SYSTEM_MARGIN_RATE;
        let full_penalty = model.unsub_rate.clamp(0.0, 1.0) * UNSUB_PENALTY_CENTS;
        let half_penalty = (model.unsub_rate * 0.5).clamp(0.0, 1.0) * UNSUB_PENALTY_CENTS;
        assert!(full_penalty > 0.0 && half_penalty > 0.0);

        assert!(opt_out.is_some() && opt_in.is_some());
        if let (Some(no_rem), Some(with_rem)) = (opt_out, opt_in) {
            assert!(!no_rem.reminder_opt_in);
            assert!(with_rem.reminder_opt_in);
            assert!((no_rem.buy_probability - with_rem.buy_probability).abs() < 1e-12);

            // When `!reminder_opt_in`, p_unsub == 0.0 => zero unsub penalty in both margin and LTV.
            let raw_margin = no_rem.buy_probability * net_margin_cents;
            let p_advisor = no_rem.buy_probability * model.advisor_call_rate;
            let p_system = p_advisor * model.system_upgrade_rate_given_call;
            let raw_ltv =
                raw_margin + p_advisor * ADVISOR_CALL_VALUE_CENTS + p_system * system_margin_cents;

            assert!(
                (no_rem.expected_test_margin_cents - raw_margin).abs() < 1e-9,
                "expected zero unsub penalty on test margin: got {}, raw {raw_margin}",
                no_rem.expected_test_margin_cents
            );
            assert!(
                (no_rem.expected_ltv_cents - raw_ltv).abs() < 1e-9,
                "expected zero unsub penalty on LTV: got {}, raw {raw_ltv}",
                no_rem.expected_ltv_cents
            );

            // Opted-in twin incurs the full `unsub_rate * UNSUB_PENALTY_CENTS` deduction.
            assert!(
                (no_rem.expected_test_margin_cents
                    - with_rem.expected_test_margin_cents
                    - full_penalty)
                    .abs()
                    < 1e-9
            );
            assert!(
                (no_rem.expected_ltv_cents - with_rem.expected_ltv_cents - full_penalty).abs()
                    < 1e-9
            );
        }

        assert!(ev_opt_out.is_some() && ev_opt_in.is_some());
        if let (Some(no_rem), Some(with_rem)) = (ev_opt_out, ev_opt_in) {
            assert!(!no_rem.reminder_opt_in);
            assert!(with_rem.reminder_opt_in);
            assert!((no_rem.buy_probability - with_rem.buy_probability).abs() < 1e-12);

            let raw_margin = no_rem.buy_probability * net_margin_cents;
            assert!((no_rem.expected_test_margin_cents - raw_margin).abs() < 1e-9);
            assert!(
                (no_rem.expected_test_margin_cents
                    - with_rem.expected_test_margin_cents
                    - half_penalty)
                    .abs()
                    < 1e-9
            );
            assert!(
                (no_rem.expected_ltv_cents - with_rem.expected_ltv_cents - half_penalty).abs()
                    < 1e-9
            );
        }
    }

    #[test]
    fn regression_ope_lift_vs_best_static_uses_dr_ev_cents() {
        let now = TEST_NOW_MS;
        let offered_at = now - SEVEN_DAYS_MS - 3_600_000;
        let ordered_at = offered_at + 1_800_000;

        let mk_offer = |id: &str, discount_cents: i64| RecordOffer {
            offer_id: id.into(),
            attempt_id: format!("att-{id}"),
            visit_id: format!("vis-{id}"),
            person_id: format!("per-{id}"),
            email: format!("{id}@example.com"),
            offer_code: format!("CODE-{id}"),
            arm: "bandit".into(),
            discount_cents,
            list_price_cents: 2500,
            final_price_cents: 2500 - discount_cents,
            propensity_score: 0.5,
            policy_version: "v1".into(),
            segment_key: SegmentKey::HighIntentLowFriction,
            answers: BTreeMap::new(),
            offered_at,
            reminder_opt_in: true,
            unsubscribed: false,
            reminder_status: "opted_in".into(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        };
        let mk_order = |id: &str, discount_cents: i64| RecordOrder {
            order_id: format!("ord-{id}"),
            offer_id: id.into(),
            person_id: format!("per-{id}"),
            visit_id: format!("vis-{id}"),
            offer_code: format!("CODE-{id}"),
            list_price_cents: 2500,
            discount_cents,
            net_paid_cents: 2500 - discount_cents,
            cogs_cents: 1100,
            ordered_at,
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: false,
        };

        // 6-offer mature cohort where SNIPS and DR rank static policies differently:
        // - always_300: SNIPS = 1100.0¢ (best SNIPS), DR = 440.0¢
        // - always_600: SNIPS = 800.0¢,               DR = 1030.0¢ (best DR)
        // - always_1000: SNIPS = 0.0¢,                DR = 440.0 / 6.0 ≈ 73.33¢
        // Any regression back to SNIPS-based lift fails immediately by hundreds of cents.
        let offers = [
            mk_offer("o300", 300),
            mk_offer("o600-0", 600),
            mk_offer("o600-1", 600),
            mk_offer("o600-2", 600),
            mk_offer("o600-3", 600),
            mk_offer("o1000", 1000),
        ];
        let orders = [
            mk_order("o300", 300),
            mk_order("o600-0", 600),
            mk_order("o600-1", 600),
            mk_order("o600-2", 600),
            mk_order("o600-3", 600),
        ];

        let report = compute_team_report("real", now, &[], &[], &offers, &orders, &[], &[]);
        let ope = &report.bandit_comparison.off_policy_eval;
        assert_eq!(ope.mature_observations, 6);
        assert_eq!(ope.best_static_policy_key, "always_600");
        assert!((ope.best_static_snips_cents - 1100.0).abs() < 1e-9);
        assert!(ope
            .estimator_note
            .contains("Monte Carlo conditional 1/p IPS"));

        let mut best_static_dr_ev_cents = f64::NEG_INFINITY;
        let mut static_count = 0_usize;
        for p in &ope.policies {
            if p.discount_cents.is_some() {
                static_count += 1;
                if p.dr_ev_cents > best_static_dr_ev_cents {
                    best_static_dr_ev_cents = p.dr_ev_cents;
                }
            }
        }
        assert_eq!(static_count, 3);
        assert!((best_static_dr_ev_cents - 1030.0).abs() < 1e-9);

        let mut checked_300 = false;
        let mut checked_600 = false;
        let mut checked_1000 = false;
        let mut checked_bandit = false;
        for p in &ope.policies {
            let expected_lift = p.dr_ev_cents - best_static_dr_ev_cents;
            assert!(
                (p.lift_vs_best_static_cents - expected_lift).abs() < 1e-9,
                "policy {} lift ({}) != dr_ev - best_static_dr ({expected_lift})",
                p.policy_key,
                p.lift_vs_best_static_cents
            );
            match p.policy_key.as_str() {
                "always_300" => {
                    assert!((p.snips_ev_cents - 1100.0).abs() < 1e-9);
                    assert!((p.dr_ev_cents - 440.0).abs() < 1e-9);
                    assert!((p.lift_vs_best_static_cents + 590.0).abs() < 1e-9);
                    checked_300 = true;
                }
                "always_600" => {
                    assert!((p.snips_ev_cents - 800.0).abs() < 1e-9);
                    assert!((p.dr_ev_cents - 1030.0).abs() < 1e-9);
                    assert!(p.lift_vs_best_static_cents.abs() < 1e-12);
                    checked_600 = true;
                }
                "always_1000" => {
                    assert_eq!(p.snips_ev_cents, 0.0);
                    assert!((p.dr_ev_cents - (440.0 / 6.0)).abs() < 1e-9);
                    checked_1000 = true;
                }
                "current_bandit" => {
                    checked_bandit = true;
                }
                _ => {}
            }
        }
        assert!(checked_300 && checked_600 && checked_1000 && checked_bandit);

        // Lock the same invariant on the 2-fold cross-fitted (>= 100 obs) 3,600-visitor cohort.
        let ds = generate_synthetic_dataset(now, 3600, 2026);
        let syn_report = compute_team_report(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        let syn_ope = &syn_report.bandit_comparison.off_policy_eval;
        assert!(syn_ope.mature_observations >= 100);
        assert!(syn_ope
            .estimator_note
            .contains("Monte Carlo conditional 1/p IPS"));

        let mut syn_best_key = "";
        let mut syn_best_dr = f64::NEG_INFINITY;
        for p in &syn_ope.policies {
            if p.discount_cents.is_some() && p.dr_ev_cents > syn_best_dr {
                syn_best_dr = p.dr_ev_cents;
                syn_best_key = p.policy_key.as_str();
            }
        }
        assert_eq!(syn_ope.best_static_policy_key, syn_best_key);
        for p in &syn_ope.policies {
            let expected_lift = p.dr_ev_cents - syn_best_dr;
            assert!(
                (p.lift_vs_best_static_cents - expected_lift).abs() < 1e-9,
                "synthetic OPE policy {} lift ({}) != dr_ev - best_static_dr ({expected_lift})",
                p.policy_key,
                p.lift_vs_best_static_cents
            );
            if p.policy_key == syn_ope.best_static_policy_key {
                assert!(p.lift_vs_best_static_cents.abs() < 1e-12);
            }
        }
    }

    #[test]
    fn regression_cac_to_zero_ad_attribution_verdicts() {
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
            report.ad_attribution.len() >= 2,
            "expected both zero-CAC referral and paid attribution rows"
        );

        let mut referral_zero_cac_rows = 0_usize;
        let mut paid_rows = 0_usize;
        for row in &report.ad_attribution {
            assert!(
                row.max_cac_cents >= 0,
                "max_cac_cents must be non-negative for {}/{}: got {}",
                row.source,
                row.ad_id,
                row.max_cac_cents
            );
            assert_eq!(
                row.max_cac_cents,
                row.settled_contribution_per_visitor_cents.round().max(0.0) as i64
            );
            assert!(row.net_contribution_per_visitor_cents < row.net_rev_per_visitor_cents);
            if row.channel_action == "scale" {
                assert!(
                    row.settled_visits >= 30 && row.settled_contribution_per_visitor_cents >= 150.0
                );
            }
            assert!(
                matches!(
                    row.channel_action.as_str(),
                    "organic" | "scale" | "hold" | "pause"
                ),
                "unexpected channel_action '{}' for {}/{}",
                row.channel_action,
                row.source,
                row.ad_id
            );

            if row.is_zero_cac {
                assert_eq!(
                    row.channel_action, "organic",
                    "zero-CAC row {}/{} must have channel_action == \"organic\"",
                    row.source, row.ad_id
                );
                if row.source.eq_ignore_ascii_case("referral") && row.visits > 0 {
                    referral_zero_cac_rows += 1;
                }
            } else {
                assert_ne!(
                    row.channel_action, "organic",
                    "paid row {}/{} must not have channel_action == \"organic\"",
                    row.source, row.ad_id
                );
                paid_rows += 1;
            }
        }

        assert!(
            referral_zero_cac_rows >= 1,
            "expected at least one zero-CAC referral row with visits > 0"
        );
        assert!(
            paid_rows >= 1,
            "expected at least one paid (is_zero_cac == false) ad attribution row"
        );

        // Lock case-insensitive zero-CAC classification ("referral", "direct", "organic", default)
        // alongside a paid source on a minimal real-scope cohort.
        let mk_visit = |id: &str, src: Option<&str>| RecordVisit {
            visit_id: format!("cac-vis-{id}"),
            visitor_id: format!("cac-v-{id}"),
            started_at: TEST_NOW_MS - 3_600_000,
            utm_source: src.map(str::to_string),
            utm_medium: None,
            utm_campaign: Some(format!("camp-{id}")),
            utm_content: None,
            ad_id: Some(format!("ad-{id}")),
            referrer: None,
            is_synthetic: false,
        };
        let real_visits = [
            mk_visit("ref", Some("Referral")),
            mk_visit("dir", Some("DIRECT")),
            mk_visit("org", Some("Organic")),
            mk_visit("none", None),
            mk_visit("paid", Some("Google")),
        ];
        let real_report =
            compute_team_report("real", TEST_NOW_MS, &real_visits, &[], &[], &[], &[], &[]);

        let mut real_zero_cac_visits = 0_usize;
        let mut real_paid_rows = 0_usize;
        for row in &real_report.ad_attribution {
            assert!(row.max_cac_cents >= 0);
            assert!(matches!(
                row.channel_action.as_str(),
                "organic" | "scale" | "hold" | "pause"
            ));
            if row.source.eq_ignore_ascii_case("referral")
                || row.source.eq_ignore_ascii_case("direct")
                || row.source.eq_ignore_ascii_case("organic")
            {
                assert!(
                    row.is_zero_cac,
                    "source '{}' must classify as is_zero_cac == true",
                    row.source
                );
                assert_eq!(row.channel_action, "organic");
                real_zero_cac_visits += row.visits;
            } else {
                assert!(
                    !row.is_zero_cac,
                    "paid source '{}' must classify as is_zero_cac == false",
                    row.source
                );
                assert_eq!(row.channel_action, "hold");
                real_paid_rows += 1;
            }
        }
        assert_eq!(real_zero_cac_visits, 4);
        assert_eq!(real_paid_rows, 1);
    }

    /// One visit whose offer went out at `offered_at`, with an order `buy_after` later if given.
    fn claimant(
        i: usize,
        arm: &str,
        offered_at: i64,
        partner: usize,
        net_paid_cents: i64,
        buy_after: Option<i64>,
    ) -> (RecordVisit, RecordOffer, Option<RecordOrder>) {
        let discount_cents = 2500 - net_paid_cents;
        let visit = RecordVisit {
            visit_id: format!("vis-{i}"),
            visitor_id: format!("v-{i}"),
            started_at: offered_at,
            utm_source: Some("google".into()),
            utm_medium: None,
            utm_campaign: Some("camp".into()),
            utm_content: None,
            ad_id: Some("ad".into()),
            referrer: None,
            is_synthetic: false,
        };
        let offer = RecordOffer {
            offer_id: format!("off-{i}"),
            attempt_id: format!("att-{i}"),
            visit_id: format!("vis-{i}"),
            person_id: format!("per-{i}"),
            email: format!("{i}@example.invalid"),
            offer_code: format!("CODE-{i}"),
            arm: arm.into(),
            discount_cents,
            list_price_cents: 2500,
            final_price_cents: net_paid_cents,
            propensity_score: 1.0 / 3.0,
            is_exploration: false,
            policy_version: "v1".into(),
            segment_key: SegmentKey::ModerateIntentInvested,
            answers: BTreeMap::from([(2, partner)]),
            offered_at,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "no_opt_in".into(),
            is_retake_return: false,
            is_synthetic: false,
        };
        let order = buy_after.map(|after| RecordOrder {
            order_id: format!("ord-{i}"),
            offer_id: format!("off-{i}"),
            person_id: format!("per-{i}"),
            visit_id: format!("vis-{i}"),
            offer_code: format!("CODE-{i}"),
            list_price_cents: 2500,
            discount_cents,
            net_paid_cents,
            cogs_cents: 1100,
            ordered_at: offered_at + after,
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: false,
        });
        (visit, offer, order)
    }

    fn report_on(people: Vec<(RecordVisit, RecordOffer, Option<RecordOrder>)>) -> TeamReport {
        let (mut visits, mut offers, mut orders) = (Vec::new(), Vec::new(), Vec::new());
        for (visit, offer, order) in people {
            visits.push(visit);
            offers.push(offer);
            orders.extend(order);
        }
        compute_team_report(
            "real",
            TEST_NOW_MS,
            &visits,
            &[],
            &offers,
            &orders,
            &[],
            &[],
        )
    }

    #[test]
    fn channel_verdicts_use_contribution_after_kit_cost() {
        let verdict = |age: i64, visits: usize, buyers: usize, net_paid_cents: i64| {
            let report = report_on(
                (0..visits)
                    .map(|i| {
                        let bought = (i < buyers).then_some(3_600_000);
                        claimant(i, "bandit", TEST_NOW_MS - age, 1, net_paid_cents, bought)
                    })
                    .collect(),
            );
            assert_eq!(report.ad_attribution.len(), 1);
            report.ad_attribution[0].clone()
        };
        let settled = 8 * ONE_DAY_MS;
        let mut delayed = claimant(0, "bandit", TEST_NOW_MS - ONE_DAY_MS, 1, 1900, Some(0));
        delayed.0.started_at = TEST_NOW_MS - settled;
        let mut older = claimant(1, "bandit", TEST_NOW_MS - settled, 1, 1900, Some(0));
        older.2.as_mut().unwrap().cogs_cents = 1200;
        let mixed = report_on(vec![delayed, older]);
        let ad = &mixed.ad_attribution[0];
        assert_eq!((ad.visits, ad.settled_visits, ad.orders), (2, 1, 2));
        assert_eq!(ad.net_contribution_per_visitor_cents, 750.0);
        assert_eq!(ad.max_cac_cents, 700);

        let profitable = verdict(settled, 100, 30, 1900);
        assert_eq!(profitable.channel_action, "scale");
        assert_eq!(profitable.max_cac_cents, 240);
        assert!((profitable.net_contribution_per_visitor_cents - 240.0).abs() < 1e-9);
        assert!((profitable.net_rev_per_visitor_cents - 570.0).abs() < 1e-9);

        let thin = verdict(settled, 100, 20, 1500);
        assert!(thin.net_rev_per_visitor_cents >= 150.0);
        assert_eq!(thin.max_cac_cents, 80);
        assert_eq!(thin.channel_action, "hold");

        for (net_paid, contribution) in [(1100, 0.0), (1000, -50.0), (500, -300.0)] {
            let losing = verdict(settled, 100, 50, net_paid);
            assert!(losing.net_rev_per_visitor_cents >= 150.0);
            assert!((losing.net_contribution_per_visitor_cents - contribution).abs() < 1e-9);
            assert_eq!(losing.max_cac_cents, 0);
            assert_eq!(losing.channel_action, "pause");
        }
        assert_eq!(verdict(settled, 39, 20, 500).channel_action, "hold");

        // People still inside their week decide nothing, whether or not some already bought.
        for buyers in [0, 30] {
            let fresh = verdict(ONE_DAY_MS, 100, buyers, 1900);
            assert_eq!(fresh.channel_action, "hold");
            assert_eq!(fresh.settled_visits, 0);
            assert_eq!(fresh.max_cac_cents, 0);
            assert_eq!(fresh.orders, buyers);
        }
    }

    #[test]
    fn an_offer_is_judged_from_exactly_seven_days() {
        let at = |age: i64, buy_after: Option<i64>| {
            report_on(vec![claimant(
                0,
                "random_holdout",
                TEST_NOW_MS - age,
                1,
                1900,
                buy_after,
            )])
            .kpis
        };
        for (age, buy_after, mature, bought) in [
            (SEVEN_DAYS_MS - 1, None, 0, 0),
            (SEVEN_DAYS_MS - 1, Some(0), 0, 0),
            (SEVEN_DAYS_MS, None, 1, 0),
            (SEVEN_DAYS_MS, Some(SEVEN_DAYS_MS), 1, 1),
            (8 * ONE_DAY_MS, Some(SEVEN_DAYS_MS + 1), 1, 0),
            (8 * ONE_DAY_MS, Some(-1), 1, 0),
        ] {
            let kpis = at(age, buy_after);
            assert_eq!((kpis.mature_offers, kpis.orders_7d), (mature, bought));
            assert_eq!(kpis.immature_offers, 1 - mature);
            assert_eq!(
                kpis.net_contribution_per_claimant_cents,
                800.0 * bought as f64
            );
        }
    }

    #[test]
    fn lift_needs_results_from_both_arms() {
        let lift = |random_age: i64| {
            let people = (0..40).map(|i| {
                let (arm, age) = if i % 2 == 0 {
                    ("random_holdout", random_age)
                } else {
                    ("bandit", 8 * ONE_DAY_MS)
                };
                claimant(
                    i,
                    arm,
                    TEST_NOW_MS - age,
                    1,
                    1900,
                    (i % 4 == 1).then_some(1000),
                )
            });
            let report = report_on(people.collect());
            let segments: f64 = report
                .bandit_comparison
                .elasticity_segments
                .iter()
                .map(|s| s.bandit_lift_vs_random_cents)
                .sum();
            (report.kpis.bandit_lift_cents, segments)
        };
        assert_eq!(lift(ONE_DAY_MS), (0.0, 0.0));
        assert_eq!(lift(8 * ONE_DAY_MS), (400.0, 400.0));
    }

    #[test]
    fn intent_requires_twenty_per_side_and_consistent_discount_direction() {
        for (group, rest) in [(19, 60), (60, 19), (20, 20)] {
            for discount in [300, 1000] {
                let random = group + rest;
                let people = (0..random * 10 / 3)
                    .map(|i| {
                        let holdout = i < random;
                        let arm = if holdout { "random_holdout" } else { "bandit" };
                        let tier = if holdout {
                            [300, 600, 1000][i % 3]
                        } else {
                            discount
                        };
                        let partner = usize::from(i >= group && holdout);
                        // Answer 0 has higher observed than equal-price conversion.
                        let bought = (!holdout || partner == 1).then_some(1000);
                        claimant(
                            i,
                            arm,
                            TEST_NOW_MS - SEVEN_DAYS_MS,
                            partner,
                            2500 - tier,
                            bought,
                        )
                    })
                    .collect();
                let report = report_on(people);
                assert_eq!(report.proof.randomization, CheckStatus::Passed);
                let row = report
                    .intent_leaderboard
                    .iter()
                    .find(|r| r.question_key == "q3_partner" && r.answer_index == 0)
                    .unwrap();
                let eligible = group >= 20 && rest >= 20;
                assert_eq!(row.fdr_significant, eligible);
                assert_eq!(row.naive_misleading, eligible && discount == 1000);
                assert_eq!(row.misleading_reason.is_some(), row.naive_misleading);
                if let Some(reason) = &row.misleading_reason {
                    assert!(reason.contains("$10.00 vs $6.33 uniform"));
                    assert!(reason.contains("equal-price estimate 0.0%"));
                    assert_eq!(reason.matches("rank #").count(), 2);
                }
            }
        }
    }

    #[test]
    fn a_quiz_reopened_by_changing_q1_is_not_finished() {
        let exposure = |step: usize, answered: bool| RecordExposure {
            attempt_id: "att-0".into(),
            visit_id: "vis-0".into(),
            visitor_id: "v-0".into(),
            step_index: step,
            question_key: if step == 1 {
                "q2_wake_3am".into()
            } else {
                format!("q{}", step + 1)
            },
            branch_key: if step == 1 {
                "wake_3am".into()
            } else {
                "core".into()
            },
            shown_at: TEST_NOW_MS - ONE_DAY_MS,
            answered_at: answered.then_some(TEST_NOW_MS - ONE_DAY_MS + 1000 * step as i64),
            answer_index: answered.then_some(1),
            latency_ms: None,
            is_synthetic: false,
        };
        let completed = |q2_answered: bool| {
            let exposures: Vec<RecordExposure> =
                (0..7).map(|s| exposure(s, s != 1 || q2_answered)).collect();
            let (visit, ..) = claimant(0, "bandit", TEST_NOW_MS - ONE_DAY_MS, 1, 1900, None);
            let r = compute_team_report(
                "real",
                TEST_NOW_MS,
                &[visit],
                &exposures,
                &[],
                &[],
                &[],
                &[],
            );
            assert_eq!(r.ad_attribution[0].quiz_completed, r.kpis.quiz_completed);
            assert_eq!(
                r.daily.iter().map(|d| d.quiz_completed).sum::<usize>(),
                r.kpis.quiz_completed
            );
            r.kpis.quiz_completed
        };
        assert_eq!(completed(true), 1);
        assert_eq!(completed(false), 0);
    }

    #[test]
    fn ad_and_segment_rows_report_mature_counts() {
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
        let mature: usize = report.ad_attribution.iter().map(|a| a.mature_offers).sum();
        assert_eq!(mature, report.kpis.mature_offers);
        assert!(report
            .ad_attribution
            .iter()
            .all(|a| a.mature_offers < a.offers));
    }

    #[test]
    fn daily_series_counts_observed_records_per_utc_day() {
        let build = |now: i64, ds: &SyntheticDataset| {
            compute_team_report(
                "synthetic",
                now,
                &ds.visits,
                &ds.exposures,
                &ds.offers,
                &ds.orders,
                &ds.events,
                &ds.policy_history,
            )
        };
        let ds = generate_synthetic_dataset(TEST_NOW_MS, 3600, 2026);
        let report = build(TEST_NOW_MS, &ds);
        let sum = |f: fn(&DailyPoint) -> usize| report.daily.iter().map(f).sum::<usize>();
        assert_eq!(sum(|p| p.visits), report.kpis.total_visits);
        assert_eq!(sum(|p| p.quiz_completed), report.kpis.quiz_completed);
        assert_eq!(sum(|p| p.offers), report.kpis.total_offers);
        assert_eq!(sum(|p| p.orders), report.kpis.total_orders);
        assert_eq!(
            report
                .daily
                .iter()
                .map(|p| p.net_revenue_cents)
                .sum::<i64>(),
            report.kpis.total_net_revenue_cents
        );
        // TEST_NOW_MS is 2025-12-29 UTC and the cohort spans the 30 days before it.
        assert_eq!(report.daily.len(), 31);
        assert_eq!(report.daily[0].day, "2025-11-29");
        assert_eq!(report.daily[30].day, "2025-12-29");
        assert_eq!(report.daily, build(TEST_NOW_MS, &ds).daily);

        // One visit either side of UTC midnight on a leap day, then quiet days.
        let leap_midnight = 1_709_164_800_000_i64; // 2024-02-29T00:00:00Z
        let mut sparse = generate_synthetic_dataset(TEST_NOW_MS, 2, 2026);
        sparse.visits.truncate(2);
        sparse.visits[0].started_at = leap_midnight - 1;
        sparse.visits[1].started_at = leap_midnight;
        sparse.exposures.clear();
        sparse.offers.clear();
        sparse.orders.clear();
        sparse.events.clear();
        let quiet = build(leap_midnight + 2 * ONE_DAY_MS, &sparse).daily;
        let got: Vec<(&str, usize)> = quiet.iter().map(|p| (p.day.as_str(), p.visits)).collect();
        assert_eq!(
            got,
            [
                ("2024-02-28", 1),
                ("2024-02-29", 1),
                ("2024-03-01", 0),
                ("2024-03-02", 0)
            ]
        );

        sparse.visits.clear();
        assert!(build(TEST_NOW_MS, &sparse).daily.is_empty());
    }
}
