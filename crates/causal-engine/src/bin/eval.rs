//! Fast deterministic offline replay and autoresearch benchmark for causal-engine (Cosene METRIC format).

use causal_engine::{
    evaluate_policy_counterfactual, rank_probes_by_info_gain, sigmoid, ActionProbs, ActionWeights,
    BanditArmSpec, ContextualBanditEngine, EngineObservation, HeavyRankerScorer, LoggedBanditEvent,
    LogisticModel, ProbeCandidate, ProbeOptionDist, SparseExample, SrmPromotionGate,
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
    let mut arm_counts = [0_usize; 2];
    let mut holdout_counts = [0_usize; 3];

    for _ in 0..1500 {
        let c_idx = rng.gen_range(0..names.len());
        let ctx = names.get(c_idx).copied().unwrap_or("browser");
        let Some(dec) = prior.decide(&mut rng, ctx) else {
            continue;
        };
        let conv = rng.gen_bool(true_rate(ctx, dec.arm_id));
        if dec.channel == "random_holdout" {
            arm_counts[0] += 1;
            let h_slot = match dec.arm_id {
                300 => 0,
                600 => 1,
                _ => 2,
            };
            holdout_counts[h_slot] += 1;
            let arm_feat = 5 + h_slot;
            ml_examples.push(SparseExample {
                features: vec![c_idx, arm_feat],
                label: conv,
                weight: 1.0,
            });
        } else {
            arm_counts[1] += 1;
        }
        train_obs.push(EngineObservation {
            context_id: ctx.to_string(),
            arm_id: dec.arm_id,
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
        let Some(dec) = trained.decide(&mut rng, ctx) else {
            continue;
        };
        let conv = rng.gen_bool(true_rate(ctx, dec.arm_id));
        let reward = if conv {
            (2500 - 1100 - dec.arm_id) as f64
        } else {
            0.0
        };
        let best_ev = [300_i64, 600, 1000]
            .into_iter()
            .map(|d| true_rate(ctx, d) * (2500 - 1100 - d) as f64)
            .fold(0.0_f64, f64::max);
        if dec.channel == "bandit" {
            bandit_sum += reward;
            bandit_n += 1.0;
            oracle_sum += best_ev;
        } else {
            random_sum += reward;
            random_n += 1.0;
        }
        logged.push(LoggedBanditEvent {
            context_id: ctx.to_string(),
            arm_id: dec.arm_id,
            propensity_score: dec.propensity_score,
            reward_cents: reward,
        });
    }

    let calibrated = LogisticModel::train_auto_calibrated(8, &ml_examples, 80);
    let cv = calibrated.calibration;
    let ope = evaluate_policy_counterfactual(&logged, |ctx, arm| {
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
    });

    let bandit_avg = bandit_sum / bandit_n.max(1.0);
    let random_avg = random_sum / random_n.max(1.0);
    let oracle_avg = oracle_sum / bandit_n.max(1.0);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let _sanity = sigmoid(0.0);
    let heavy_ranker_ndcg = bench_heavy_ranker_ndcg();
    let top_probe_info_gain_bits = bench_top_probe_info_gain();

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
