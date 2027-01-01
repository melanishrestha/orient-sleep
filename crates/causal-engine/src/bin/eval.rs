//! Fast deterministic offline replay and autoresearch benchmark for causal-engine (Cosene METRIC format).

use causal_engine::{
    empirical_bayes_beta_prior, evaluate_media_intelligence, evaluate_policy_cadr,
    evaluate_policy_counterfactual, exact_beta_win_probs, rank_probes_by_info_gain,
    rank_probes_by_voi, sequential_srm_evalue, sigmoid, ActionProbs, ActionWeights, BanditArmSpec,
    ContextualBanditEngine, EngineObservation, HeavyRankerScorer, LaplaceLogisticModel,
    LoggedBanditEvent, LogisticModel, MediaChannelInput, ProbeCandidate, ProbeOptionDist,
    SparseExample, SrmPromotionGate, VoiProbeCandidate,
};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::collections::BTreeMap;
use std::time::Instant;

fn main() {
    let t0 = Instant::now();
    let mut rng = StdRng::seed_from_u64(2026_1229);

    let mut contexts = BTreeMap::new();
    let names = [
        "sure_thing",
        "price_sensitive",
        "invested_mid",
        "cautious",
        "browser",
    ];
    for &c in &names {
        contexts.insert(
            c.to_string(),
            vec![
                BanditArmSpec {
                    arm_id: 300,
                    unit_reward_cents: 1100.0,
                    alpha: 0.8,
                    beta: 7.2,
                },
                BanditArmSpec {
                    arm_id: 600,
                    unit_reward_cents: 800.0,
                    alpha: 1.1,
                    beta: 6.9,
                },
                BanditArmSpec {
                    arm_id: 1000,
                    unit_reward_cents: 400.0,
                    alpha: 2.2,
                    beta: 5.8,
                },
            ],
        );
    }

    let true_rate = |ctx: &str, arm: i64| -> f64 {
        match (ctx, arm) {
            ("sure_thing", 300) => 0.42,
            ("sure_thing", 600) => 0.45,
            ("sure_thing", 1000) => 0.48,
            ("price_sensitive", 300) => 0.05,
            ("price_sensitive", 600) => 0.14,
            ("price_sensitive", 1000) => 0.40,
            ("invested_mid", 300) => 0.18,
            ("invested_mid", 600) => 0.31,
            ("invested_mid", 1000) => 0.36,
            ("cautious", 300) => 0.11,
            ("cautious", 600) => 0.19,
            ("cautious", 1000) => 0.23,
            (_, 300) => 0.03,
            (_, 600) => 0.04,
            _ => 0.05,
        }
    };

    let prior = ContextualBanditEngine::new("v0", 0.30, 0.10, 400.0, contexts);
    let mut train_obs = Vec::with_capacity(1500);
    let mut ml_examples = Vec::with_capacity(1500);
    let mut laplace_examples = Vec::with_capacity(1500);
    let mut arm_counts = [0_usize; 2];
    let mut holdout_counts = [0_usize; 3];

    for _ in 0..1500 {
        let c_idx = rng.gen_range(0..names.len());
        let ctx = names.get(c_idx).copied().unwrap_or("browser");
        let Some((arm_id, _propensity_score, _, channel)) = prior.decide_arm(&mut rng, ctx) else {
            continue;
        };
        let conv = rng.gen_bool(true_rate(ctx, arm_id));
        let arm_slot = match arm_id {
            300 => 0,
            600 => 1,
            _ => 2,
        };
        if channel == "random_holdout" {
            arm_counts[0] += 1;
            holdout_counts[arm_slot] += 1;
            let arm_feat = 5 + arm_slot;
            ml_examples.push(SparseExample {
                features: vec![c_idx, arm_feat],
                label: conv,
                weight: 1.0,
            });
        } else {
            arm_counts[1] += 1;
        }
        laplace_examples.push(SparseExample {
            features: vec![c_idx * 3 + arm_slot],
            label: conv,
            weight: 1.0,
        });
        train_obs.push(EngineObservation {
            context_id: ctx.to_string(),
            arm_id,
            converted: conv,
        });
    }

    let gate_clean = SrmPromotionGate::evaluate(
        &arm_counts,
        &[0.3, 0.7],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        30,
    );
    let gate_skew = SrmPromotionGate::evaluate(
        &[120, 1380],
        &[0.3, 0.7],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        30,
    );
    let trained = prior.refit_from_prior(&train_obs, "v1");

    let mut bandit_sum = 0.0_f64;
    let mut bandit_n = 0.0_f64;
    let mut random_sum = 0.0_f64;
    let mut random_n = 0.0_f64;
    let mut oracle_sum = 0.0_f64;
    let mut logged = Vec::with_capacity(3000);

    for _ in 0..3000 {
        let c_idx = rng.gen_range(0..names.len());
        let ctx = names.get(c_idx).copied().unwrap_or("browser");
        let Some((arm_id, propensity_score, _, channel)) = trained.decide_arm(&mut rng, ctx) else {
            continue;
        };
        let conv = rng.gen_bool(true_rate(ctx, arm_id));
        let reward = if conv {
            (2500 - 1100 - arm_id) as f64
        } else {
            0.0
        };
        let best_ev = [300_i64, 600, 1000]
            .into_iter()
            .map(|d| true_rate(ctx, d) * (2500 - 1100 - d) as f64)
            .fold(0.0_f64, f64::max);
        if channel == "bandit" {
            bandit_sum += reward;
            bandit_n += 1.0;
            oracle_sum += best_ev;
        } else {
            random_sum += reward;
            random_n += 1.0;
        }
        logged.push(LoggedBanditEvent {
            context_id: ctx.to_string(),
            arm_id,
            propensity_score,
            reward_cents: reward,
        });
    }

    let calibrated = LogisticModel::train_auto_calibrated(8, &ml_examples, 80);
    let cv = calibrated.calibration.clone();
    let target_policy = |ctx: &str, arm: i64| -> f64 {
        let best_arm = match ctx {
            "sure_thing" | "browser" => 300,
            "price_sensitive" => 1000,
            _ => 600,
        };
        if arm == best_arm {
            1.0
        } else {
            0.0
        }
    };
    let ope = evaluate_policy_counterfactual(&logged, target_policy);
    let cadr = evaluate_policy_cadr(&logged, &[300, 600, 1000], target_policy, 1100.0);
    let target_oracle_ev = names
        .iter()
        .map(|&ctx| {
            let best_arm = match ctx {
                "sure_thing" | "browser" => 300,
                "price_sensitive" => 1000,
                _ => 600,
            };
            true_rate(ctx, best_arm) * (2500 - 1100 - best_arm) as f64
        })
        .sum::<f64>()
        / (names.len() as f64);
    let cadr_abs_error_cents = (cadr.cadr_ev_cents - target_oracle_ev).abs();
    let seq_srm_clean = sequential_srm_evalue(&arm_counts, &[0.3, 0.7], 20.0);
    let seq_srm_skew = sequential_srm_evalue(&[120, 1380], &[0.3, 0.7], 20.0);

    let laplace = LaplaceLogisticModel::train_laplace_auto_calibrated(15, &laplace_examples, 40);
    let arms = [300_i64, 600, 1000];
    let mut covered = 0_usize;
    let mut total_cells = 0_usize;
    for (c_idx, &ctx) in names.iter().enumerate() {
        for (arm_slot, &arm_id) in arms.iter().enumerate() {
            let pred = laplace.predict_with_interval(&[c_idx * 3 + arm_slot]);
            let truth = true_rate(ctx, arm_id);
            if pred.ci_low <= truth && truth <= pred.ci_high {
                covered += 1;
            }
            total_cells += 1;
        }
    }
    let laplace_ci_coverage = if total_cells > 0 {
        (covered as f64) / (total_cells as f64)
    } else {
        0.0
    };

    let mut max_bias_err = 0.0_f64;
    let mut map_theta = Vec::with_capacity(1 + laplace.calibrated.model.weights.len());
    map_theta.push(laplace.calibrated.model.intercept);
    map_theta.extend_from_slice(&laplace.calibrated.model.weights);
    for c_idx in 0..names.len() {
        for arm_slot in 0..arms.len() {
            let feats = &[c_idx * 3 + arm_slot];
            let direct_prob = laplace.score_sample(&map_theta, feats);
            let expected_prob = laplace.calibrated.predict_proba(feats);
            max_bias_err = max_bias_err.max((direct_prob - expected_prob).abs());
        }
    }
    let laplace_posterior_sample_bias_err = max_bias_err;

    let bandit_avg = bandit_sum / bandit_n.max(1.0);
    let random_avg = random_sum / random_n.max(1.0);
    let oracle_avg = oracle_sum / bandit_n.max(1.0);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let _sanity = sigmoid(0.0);
    let heavy_ranker_ndcg = bench_heavy_ranker_ndcg();
    let top_probe_info_gain_bits = bench_top_probe_info_gain();
    let hierarchical_eb_mse_reduction = bench_hierarchical_eb_mse_reduction();
    let top_probe_voi_cents_per_min = bench_top_probe_voi_cents_per_min();
    let (media_allocation_hhi, media_fatigue_evalue) = bench_media_intelligence();

    println!("---");
    println!("METRIC primary_ms={elapsed_ms:.3}");
    println!("METRIC roc_auc={:.4}", cv.roc_auc);
    println!("METRIC brier_score={:.4}", cv.brier_score);
    println!("METRIC ece={:.4}", cv.ece);
    println!("METRIC bandit_lift_cents={:.2}", bandit_avg - random_avg);
    println!(
        "METRIC regret_vs_oracle_cents={:.2}",
        (oracle_avg - bandit_avg).max(0.0)
    );
    println!("METRIC oracle_aipw_cents={:.2}", ope.dr_aipw_cents);
    println!(
        "METRIC srm_gate_clean_pass={}",
        usize::from(gate_clean.allowed)
    );
    println!(
        "METRIC srm_gate_skew_blocked={}",
        usize::from(!gate_skew.allowed)
    );
    println!("METRIC heavy_ranker_ndcg={heavy_ranker_ndcg:.4}");
    println!("METRIC top_probe_info_gain_bits={top_probe_info_gain_bits:.4}");
    println!("METRIC cadr_abs_error_cents={cadr_abs_error_cents:.2}");
    println!(
        "METRIC sequential_srm_clean_p={:.4}",
        seq_srm_clean.always_valid_p
    );
    println!(
        "METRIC sequential_srm_skew_evalue={:.4e}",
        seq_srm_skew.e_value
    );
    println!("METRIC laplace_ci_coverage={laplace_ci_coverage:.4}");
    println!("METRIC laplace_posterior_sample_bias_err={laplace_posterior_sample_bias_err:.2e}");
    println!("METRIC hierarchical_eb_mse_reduction={hierarchical_eb_mse_reduction:.4}");
    println!("METRIC top_probe_voi_cents_per_min={top_probe_voi_cents_per_min:.2}");
    println!("METRIC media_allocation_hhi={media_allocation_hhi:.4}");
    println!("METRIC media_fatigue_evalue={media_fatigue_evalue:.4}");
    println!("METRIC calibration_bias={:.4}", calibrated.safe_bias());
    println!(
        "METRIC beta_quadrature_max_err={:.2e}",
        bench_beta_quadrature_max_err()
    );
    println!(
        "METRIC group_rerank_diverse={}",
        bench_group_rerank_diverse()
    );
}

/// Max absolute error of `exact_beta_win_probs` vs analytical closed forms:
/// `Beta(2,1)` vs `Beta(1,1)` = `2/3 | 1/3`, reward-scaled `2*U` vs `U` = `3/4 | 1/4`.
fn bench_beta_quadrature_max_err() -> f64 {
    type QuadCase = ([(f64, f64, f64); 2], [f64; 2]);
    let cases: [QuadCase; 2] = [
        ([(2.0, 1.0, 1.0), (1.0, 1.0, 1.0)], [2.0 / 3.0, 1.0 / 3.0]),
        ([(1.0, 1.0, 2.0), (1.0, 1.0, 1.0)], [0.75, 0.25]),
    ];
    let mut max_err = 0.0_f64;
    for (arms, expected) in &cases {
        let probs = exact_beta_win_probs(arms);
        if probs.len() != expected.len() {
            max_err = max_err.max(1.0);
            continue;
        }
        for (p, e) in probs.iter().zip(expected.iter()) {
            max_err = max_err.max((p - e).abs());
        }
    }
    max_err
}

/// `1` when `rerank_by_group` keeps the dominant lead first yet interleaves the second group
/// ahead of the leader group's close runner-ups; else `0`.
fn bench_group_rerank_diverse() -> usize {
    let scorer = HeavyRankerScorer::new(ActionWeights {
        w_purchase: 1_000.0,
        w_advisor_book: 1_000.0,
        w_partner_share: 300.0,
        w_email_engage: 60.0,
        w_unsubscribe: 250.0,
        w_fatigue_drop: 180.0,
        diversity_floor: 0.45,
        diversity_decay: 0.78,
    });
    let groups = ["meta", "meta", "meta", "referral", "referral"];
    let scores = [10.0_f64, 9.9, 9.8, 9.5, 9.0];
    let items: Vec<(usize, f64, &str)> = groups
        .iter()
        .zip(scores.iter())
        .enumerate()
        .map(|(idx, (&group, &score))| (idx, score, group))
        .collect();
    let order = scorer.rerank_by_group(&items);

    let lead_is_dominant = order.first().copied() == Some(0);
    let second_group = order.get(1).and_then(|&idx| groups.get(idx)).copied();
    let interleaved = second_group.is_some() && second_group != groups.first().copied();
    usize::from(order.len() == items.len() && lead_is_dominant && interleaved)
}

fn jitter_prob(rng: &mut StdRng, val: f64, span: f64) -> f64 {
    (val + rng.gen_range(-span..span)).clamp(0.0, 1.0)
}

fn dcg_at_k(gains: &[f64], k: usize) -> f64 {
    let mut sum = 0.0_f64;
    for (rank, &gain) in gains.iter().take(k).enumerate() {
        let denom = ((rank + 2) as f64).log2();
        sum += gain.max(0.0) / denom;
    }
    sum
}

fn bench_heavy_ranker_ndcg() -> f64 {
    let weights = ActionWeights {
        w_purchase: 1_100.0,
        w_advisor_book: 1_500.0,
        w_partner_share: 350.0,
        w_email_engage: 60.0,
        w_unsubscribe: 250.0,
        w_fatigue_drop: 180.0,
        diversity_floor: 0.45,
        diversity_decay: 0.78,
    };
    let scorer = HeavyRankerScorer::new(weights);
    let mut rng = StdRng::seed_from_u64(2026_1230);

    let mut scored: Vec<(f64, f64)> = Vec::with_capacity(40);
    let mut ideal_gains: Vec<f64> = Vec::with_capacity(40);

    for idx in 0..40_u32 {
        let p_purchase = rng.gen_range(0.03_f64..0.48_f64);
        let adv_ratio = rng.gen_range(0.45_f64..0.85_f64);
        let p_advisor_book = (p_purchase * adv_ratio).clamp(0.0, 1.0);
        let p_partner_share = rng.gen_range(0.02_f64..0.28_f64);
        let p_email_engage = rng.gen_range(0.10_f64..0.65_f64);
        let p_unsubscribe = rng.gen_range(0.01_f64..0.32_f64);
        let p_fatigue_drop = rng.gen_range(0.02_f64..0.38_f64);
        let repeat_exposures = idx % 5;

        let true_probs = ActionProbs {
            p_purchase,
            p_advisor_book,
            p_partner_share,
            p_email_engage,
            p_unsubscribe,
            p_fatigue_drop,
        };
        let pred_probs = ActionProbs {
            p_purchase: jitter_prob(&mut rng, p_purchase, 0.035),
            p_advisor_book: jitter_prob(&mut rng, p_advisor_book, 0.035),
            p_partner_share: jitter_prob(&mut rng, p_partner_share, 0.030),
            p_email_engage: jitter_prob(&mut rng, p_email_engage, 0.040),
            p_unsubscribe: jitter_prob(&mut rng, p_unsubscribe, 0.025),
            p_fatigue_drop: jitter_prob(&mut rng, p_fatigue_drop, 0.025),
        };

        let true_score = scorer.score(&true_probs, repeat_exposures);
        let pred_score = scorer.score(&pred_probs, repeat_exposures);
        let true_gain = true_score.final_score.max(0.0);
        scored.push((pred_score.final_score, true_gain));
        ideal_gains.push(true_gain);
    }

    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    ideal_gains.sort_by(|a, b| b.total_cmp(a));

    let mut ranked_gains = Vec::with_capacity(scored.len());
    for &(_, gain) in &scored {
        ranked_gains.push(gain);
    }

    let dcg = dcg_at_k(&ranked_gains, 10);
    let idcg = dcg_at_k(&ideal_gains, 10);
    if idcg > 0.0 {
        (dcg / idcg).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn probe_opt(option_prob: f64, positive_rate: f64) -> ProbeOptionDist {
    ProbeOptionDist {
        option_prob,
        positive_rate,
    }
}

fn bench_top_probe_info_gain() -> f64 {
    let candidates = [
        ProbeCandidate {
            key: "q7_timeline".to_string(),
            options: vec![
                probe_opt(0.25, 0.52),
                probe_opt(0.30, 0.24),
                probe_opt(0.25, 0.11),
                probe_opt(0.20, 0.03),
            ],
        },
        ProbeCandidate {
            key: "q6_barrier".to_string(),
            options: vec![
                probe_opt(0.30, 0.14),
                probe_opt(0.25, 0.09),
                probe_opt(0.20, 0.26),
                probe_opt(0.25, 0.44),
            ],
        },
        ProbeCandidate {
            key: "q3_bed_partner".to_string(),
            options: vec![
                probe_opt(0.35, 0.19),
                probe_opt(0.35, 0.32),
                probe_opt(0.20, 0.22),
                probe_opt(0.10, 0.14),
            ],
        },
        ProbeCandidate {
            key: "q1_wake_pattern".to_string(),
            options: vec![
                probe_opt(0.30, 0.26),
                probe_opt(0.30, 0.24),
                probe_opt(0.20, 0.22),
                probe_opt(0.20, 0.19),
            ],
        },
    ];

    let ranked = rank_probes_by_info_gain(&candidates);
    ranked.first().map_or(0.0, |top| top.info_gain_bits)
}

fn bench_hierarchical_eb_mse_reduction() -> f64 {
    let mut rng = StdRng::seed_from_u64(2026_1231);
    let specs: [(f64, usize); 10] = [
        (0.24, 150),
        (0.26, 150),
        (0.25, 150),
        (0.23, 150),
        (0.22, 10),
        (0.27, 10),
        (0.24, 8),
        (0.26, 12),
        (0.25, 10),
        (0.28, 10),
    ];
    let mut counts = Vec::with_capacity(specs.len());
    for &(true_p, n) in &specs {
        let mut succ = 0_usize;
        for _ in 0..n {
            if rng.gen_bool(true_p) {
                succ += 1;
            }
        }
        counts.push((succ as f64, (n - succ) as f64));
    }

    let prior = empirical_bayes_beta_prior(&counts, 1.0, 1.0, 1.0, 200.0);
    let mut unpooled_sq_err = 0.0_f64;
    let mut eb_sq_err = 0.0_f64;
    let mut sparse_n = 0_usize;
    for (&(true_p, n), &(succ, fail)) in specs.iter().zip(counts.iter()) {
        if n > 20 {
            continue;
        }
        let nf = succ + fail;
        let unpooled = (1.0 + succ) / (2.0 + nf);
        let eb = (prior.alpha + succ) / (prior.alpha + prior.beta + nf);
        unpooled_sq_err += (unpooled - true_p) * (unpooled - true_p);
        eb_sq_err += (eb - true_p) * (eb - true_p);
        sparse_n += 1;
    }
    if sparse_n == 0 || unpooled_sq_err <= 1e-12 {
        return 0.0;
    }
    (unpooled_sq_err - eb_sq_err) / unpooled_sq_err
}

fn bench_top_probe_voi_cents_per_min() -> f64 {
    let candidates = [
        VoiProbeCandidate {
            key: "q7_timeline".to_string(),
            median_seconds: 12.0,
            survival_rate: 0.94,
            margin_spread_cents: 700.0,
            options: vec![
                probe_opt(0.25, 0.52),
                probe_opt(0.30, 0.24),
                probe_opt(0.25, 0.11),
                probe_opt(0.20, 0.03),
            ],
        },
        VoiProbeCandidate {
            key: "q6_barrier".to_string(),
            median_seconds: 18.0,
            survival_rate: 0.88,
            margin_spread_cents: 650.0,
            options: vec![
                probe_opt(0.30, 0.14),
                probe_opt(0.25, 0.09),
                probe_opt(0.20, 0.26),
                probe_opt(0.25, 0.44),
            ],
        },
        VoiProbeCandidate {
            key: "q3_bed_partner".to_string(),
            median_seconds: 24.0,
            survival_rate: 0.82,
            margin_spread_cents: 450.0,
            options: vec![
                probe_opt(0.35, 0.19),
                probe_opt(0.35, 0.32),
                probe_opt(0.20, 0.22),
                probe_opt(0.10, 0.14),
            ],
        },
    ];
    let ranked = rank_probes_by_voi(&candidates);
    ranked.first().map_or(0.0, |top| top.voi_cents_per_min)
}

fn bench_media_intelligence() -> (f64, f64) {
    let inputs = [
        MediaChannelInput {
            channel_id: "paid_search_brand".to_string(),
            creative_id: "headline_a".to_string(),
            is_organic: false,
            visits: 200,
            mature_visits: 0,
            mature_offers: 160,
            conversions_7d: 40,
            net_contribution_cents: 96_000.0,
            recent_visits: 80,
            recent_conversions: 20,
            prior_visits: 80,
            prior_conversions: 20,
            intent_score: 0.85,
        },
        MediaChannelInput {
            channel_id: "paid_social_video".to_string(),
            creative_id: "reel_b".to_string(),
            is_organic: false,
            visits: 200,
            mature_visits: 0,
            mature_offers: 160,
            conversions_7d: 24,
            net_contribution_cents: 43_200.0,
            recent_visits: 80,
            recent_conversions: 12,
            prior_visits: 80,
            prior_conversions: 12,
            intent_score: 0.55,
        },
        MediaChannelInput {
            channel_id: "paid_display_retarget".to_string(),
            creative_id: "banner_v1".to_string(),
            is_organic: false,
            visits: 240,
            mature_visits: 0,
            mature_offers: 200,
            conversions_7d: 30,
            net_contribution_cents: 36_000.0,
            recent_visits: 120,
            recent_conversions: 6,
            prior_visits: 120,
            prior_conversions: 24,
            intent_score: 0.45,
        },
        MediaChannelInput {
            channel_id: "organic_seo_guide".to_string(),
            creative_id: "sleep_guide".to_string(),
            is_organic: true,
            visits: 300,
            mature_visits: 0,
            mature_offers: 200,
            conversions_7d: 50,
            net_contribution_cents: 100_000.0,
            recent_visits: 80,
            recent_conversions: 20,
            prior_visits: 80,
            prior_conversions: 20,
            intent_score: 0.75,
        },
    ];
    let report = evaluate_media_intelligence(&inputs, 800.0);
    let max_fatigue_evalue = report
        .channels
        .iter()
        .map(|c| c.fatigue_e_value)
        .fold(0.0_f64, f64::max);
    (report.budget_concentration_hhi, max_fatigue_evalue)
}
