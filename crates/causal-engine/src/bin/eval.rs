//! Fast deterministic offline replay and autoresearch benchmark for causal-engine (Cosene METRIC format).

use causal_engine::{
    cross_validate_logistic, evaluate_policy_counterfactual, sigmoid, BanditArmSpec,
    ContextualBanditEngine, EngineObservation, LoggedBanditEvent, SparseExample, SrmPromotionGate,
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

    let cv = cross_validate_logistic(8, &ml_examples, 1.5, 5);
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
}
