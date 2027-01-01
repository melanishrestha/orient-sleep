//! Domain-agnostic media intelligence engine combining Empirical-Bayes hierarchical
//! shrinkage, anytime-valid sequential creative fatigue detection, and concave
//! Hill-saturation (MMM water-filling) budget allocation.

use serde::{Deserialize, Serialize};

const DEFAULT_MARGIN_CENTS: f64 = 800.0;
const EB_ANCHOR_ALPHA: f64 = 1.5;
const EB_ANCHOR_BETA: f64 = 8.5;
const EB_MIN_KAPPA: f64 = 6.0;
const EB_MAX_KAPPA: f64 = 25.0;
const MARGIN_SHRINK_WEIGHT: f64 = 5.0;
const Z_95: f64 = 1.959_963_984_540_054;

const MIN_FATIGUE_WINDOW_VISITS: usize = 15;
const FATIGUE_ALT_SCALE_1: f64 = 0.75;
const FATIGUE_ALT_SCALE_2: f64 = 0.50;
const MIN_FATIGUE_LOG_E: f64 = -50.0;
const MAX_FATIGUE_E: f64 = 1e12;
const MAX_FATIGUE_LOG_E: f64 = 27.631_021_115_928_547;
const FATIGUE_E_THRESHOLD: f64 = 10.0;
const WATCH_E_THRESHOLD: f64 = 3.0;
const FATIGUE_DROP_PP_THRESHOLD: f64 = -3.0;
const WATCH_DROP_PP_THRESHOLD: f64 = -1.5;

const MIN_MATURE_OFFERS_FOR_ACTION: usize = 20;
const SCALE_LCB_CPA_CENTS: f64 = 100.0;
const PAUSE_UCB_CPA_CENTS: f64 = 80.0;

const HILL_GAMMA: f64 = 0.75;
const HILL_MIN_K: f64 = 0.05;
const HILL_MIN_SHARE: f64 = 1e-6;
const HILL_OUTER_ITERS: usize = 40;
const HILL_INNER_ITERS: usize = 24;

/// Per-channel (or channel × creative) aggregated input metrics for media evaluation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaChannelInput {
    pub channel_id: String,
    pub creative_id: String,
    pub is_organic: bool,
    pub visits: usize,
    #[serde(default)]
    pub mature_visits: usize,
    pub mature_offers: usize,
    pub conversions_7d: usize,
    pub net_contribution_cents: f64,
    pub recent_visits: usize,
    pub recent_conversions: usize,
    pub prior_visits: usize,
    pub prior_conversions: usize,
    pub intent_score: f64,
}

/// Recommended portfolio action for a media channel or creative.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaAction {
    Scale,
    Hold,
    Pause,
    Explore,
    OrganicLeverage,
}

/// Sequential creative fatigue classification based on recent-vs-prior conversion decay.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FatigueStatus {
    Fresh,
    Watch,
    Fatigued,
    InsufficientData,
}

/// Evaluated unit economics, fatigue diagnostics, and water-filling budget recommendation
/// for a single media channel or creative.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaChannelScore {
    pub channel_id: String,
    pub creative_id: String,
    pub is_organic: bool,
    pub visits: usize,
    pub mature_offers: usize,
    pub conversions_7d: usize,
    pub raw_max_cpa_cents: f64,
    pub eb_conv_rate: f64,
    pub eb_max_cpa_cents: f64,
    pub eb_max_cpa_lcb_cents: f64,
    pub eb_max_cpa_ucb_cents: f64,
    pub recommended_budget_share: f64,
    pub marginal_roi_cents: f64,
    pub fatigue_drop_pp: f64,
    pub fatigue_e_value: f64,
    pub fatigue_status: FatigueStatus,
    pub action: MediaAction,
}

/// Portfolio-level media intelligence summary including organic leverage and concentration.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MediaIntelligenceReport {
    pub channels: Vec<MediaChannelScore>,
    pub total_paid_visits: usize,
    pub total_organic_visits: usize,
    pub zero_cac_share: f64,
    pub organic_leverage_multiplier: f64,
    pub portfolio_eb_cpa_ceiling_cents: f64,
    pub budget_concentration_hhi: f64,
    pub top_scale_channel: Option<String>,
    pub top_fatigued_channel: Option<String>,
}

struct HillCurve {
    score_idx: usize,
    coeff: f64,
    k_pow: f64,
}

impl HillCurve {
    fn marginal_return(&self, share: f64) -> f64 {
        let s = if share.is_finite() {
            share.max(HILL_MIN_SHARE)
        } else {
            HILL_MIN_SHARE
        };
        let denom = s.powf(HILL_GAMMA) + self.k_pow;
        let denom_sq = denom * denom;
        if !denom_sq.is_finite() || denom_sq <= 0.0 {
            return 0.0;
        }
        let val = self.coeff * s.powf(HILL_GAMMA - 1.0) / denom_sq;
        if val.is_finite() && val >= 0.0 {
            val
        } else {
            0.0
        }
    }

    fn share_for_lambda(&self, lambda: f64) -> f64 {
        if lambda <= self.marginal_return(1.0) {
            return 1.0;
        }
        if lambda >= self.marginal_return(HILL_MIN_SHARE) {
            return HILL_MIN_SHARE;
        }
        let mut lo = HILL_MIN_SHARE;
        let mut hi = 1.0_f64;
        for _ in 0..HILL_INNER_ITERS {
            let mid = 0.5 * (lo + hi);
            if self.marginal_return(mid) > lambda {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        0.5 * (lo + hi)
    }
}

fn sanitize_nonneg(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

fn evaluate_fatigue(
    recent_visits: usize,
    recent_conversions: usize,
    prior_visits: usize,
    prior_conversions: usize,
) -> (f64, f64, FatigueStatus) {
    if recent_visits < MIN_FATIGUE_WINDOW_VISITS || prior_visits < MIN_FATIGUE_WINDOW_VISITS {
        return (0.0, 1.0, FatigueStatus::InsufficientData);
    }

    let r_conv = recent_conversions.min(recent_visits);
    let p_conv = prior_conversions.min(prior_visits);
    let p0 = (((p_conv as f64) + 1.0) / ((prior_visits as f64) + 2.0)).clamp(1e-4, 1.0 - 1e-4);
    let p_recent = (r_conv as f64) / (recent_visits as f64);
    let fatigue_drop_pp = (p_recent - p0) * 100.0;

    // Exact 2-point convex mixture likelihood ratio against H0: p = p0 guarantees E_{H0}[E] = 1.
    let p1 = (FATIGUE_ALT_SCALE_1 * p0).clamp(1e-6, 1.0 - 1e-6);
    let p2 = (FATIGUE_ALT_SCALE_2 * p0).clamp(1e-6, 1.0 - 1e-6);
    let k = r_conv as f64;
    let n_minus_k = (recent_visits - r_conv) as f64;
    let q0_ln = (-p0).ln_1p();

    let log_lr1 = k * (p1 / p0).ln() + n_minus_k * ((-p1).ln_1p() - q0_ln);
    let log_lr2 = k * (p2 / p0).ln() + n_minus_k * ((-p2).ln_1p() - q0_ln);
    let max_log = log_lr1.max(log_lr2);
    let log_mix =
        max_log + (0.5 * (log_lr1 - max_log).exp() + 0.5 * (log_lr2 - max_log).exp()).ln();
    let fatigue_e_value = if log_mix.is_finite() {
        log_mix
            .clamp(MIN_FATIGUE_LOG_E, MAX_FATIGUE_LOG_E)
            .exp()
            .clamp(0.0, MAX_FATIGUE_E)
    } else {
        1.0
    };

    let status = if fatigue_e_value >= FATIGUE_E_THRESHOLD
        && fatigue_drop_pp <= FATIGUE_DROP_PP_THRESHOLD
    {
        FatigueStatus::Fatigued
    } else if fatigue_e_value >= WATCH_E_THRESHOLD && fatigue_drop_pp <= WATCH_DROP_PP_THRESHOLD {
        FatigueStatus::Watch
    } else {
        FatigueStatus::Fresh
    };

    (fatigue_drop_pp, fatigue_e_value, status)
}

fn allocate_hill_budget(scores: &mut [MediaChannelScore], total_paid_visits: usize) {
    let mut active_indices: Vec<usize> = Vec::new();
    for (idx, score) in scores.iter().enumerate() {
        if !score.is_organic
            && score.action != MediaAction::Pause
            && score.eb_max_cpa_lcb_cents > 0.0
            && score.fatigue_status != FatigueStatus::Fatigued
        {
            active_indices.push(idx);
        }
    }
    if active_indices.is_empty() {
        for (idx, score) in scores.iter().enumerate() {
            if !score.is_organic
                && score.fatigue_status != FatigueStatus::Fatigued
                && score.eb_max_cpa_cents > 0.0
            {
                active_indices.push(idx);
            }
        }
    }
    if active_indices.is_empty() {
        for (idx, score) in scores.iter().enumerate() {
            if !score.is_organic && score.eb_max_cpa_cents > 0.0 {
                active_indices.push(idx);
            }
        }
    }
    if active_indices.is_empty() {
        return;
    }

    let paid_denom = total_paid_visits.max(1) as f64;
    let mut curves = Vec::with_capacity(active_indices.len());
    for idx in active_indices {
        let Some(score) = scores.get(idx) else {
            continue;
        };
        let k_i = ((score.visits as f64) / paid_denom).max(HILL_MIN_K);
        let v_i = score
            .eb_max_cpa_lcb_cents
            .max(score.eb_max_cpa_cents * 0.25)
            .max(1.0);
        let coeff = v_i * HILL_GAMMA * k_i.powf(HILL_GAMMA + 1.0);
        let k_pow = k_i.powf(HILL_GAMMA);
        curves.push(HillCurve {
            score_idx: idx,
            coeff,
            k_pow,
        });
    }

    if curves.is_empty() {
        return;
    }
    if curves.len() == 1 {
        if let Some(only) = curves.first() {
            let mroi = only.marginal_return(1.0);
            if let Some(dst) = scores.get_mut(only.score_idx) {
                dst.recommended_budget_share = 1.0;
                dst.marginal_roi_cents = mroi;
            }
        }
        return;
    }

    let min_possible_sum = (curves.len() as f64) * HILL_MIN_SHARE;
    let mut shares = vec![1.0 / (curves.len() as f64); curves.len()];
    if min_possible_sum < 1.0 {
        let mut lambda_lo = f64::INFINITY;
        let mut lambda_hi = 0.0_f64;
        for curve in &curves {
            let r_one = curve.marginal_return(1.0);
            let r_min = curve.marginal_return(HILL_MIN_SHARE);
            if r_one > 0.0 && r_one < lambda_lo {
                lambda_lo = r_one;
            }
            if r_min > lambda_hi {
                lambda_hi = r_min;
            }
        }
        lambda_lo = (lambda_lo * 0.5).max(1e-12);
        lambda_hi = lambda_hi.max(lambda_lo * 2.0);

        // Log-space bisection keeps relative precision tight across wide margin spreads.
        let mut ln_lo = lambda_lo.ln();
        let mut ln_hi = lambda_hi.ln();
        for _ in 0..HILL_OUTER_ITERS {
            let ln_mid = 0.5 * (ln_lo + ln_hi);
            let lambda = ln_mid.exp();
            let mut sum_s = 0.0_f64;
            for (curve, dst_share) in curves.iter().zip(shares.iter_mut()) {
                let s_i = curve.share_for_lambda(lambda);
                *dst_share = s_i;
                sum_s += s_i;
            }
            if sum_s > 1.0 {
                ln_lo = ln_mid;
            } else {
                ln_hi = ln_mid;
            }
        }
    }

    let total_share: f64 = shares.iter().sum();
    if total_share.is_finite() && total_share > 0.0 {
        for s in &mut shares {
            *s /= total_share;
        }
    }

    for (curve, share) in curves.iter().zip(shares) {
        let safe_share = if share.is_finite() {
            share.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let mroi = if safe_share > 0.0 {
            curve.marginal_return(safe_share)
        } else {
            0.0
        };
        if let Some(dst) = scores.get_mut(curve.score_idx) {
            dst.recommended_budget_share = safe_share;
            dst.marginal_roi_cents = mroi;
        }
    }
}

/// Evaluates channel- and creative-level media performance using Empirical-Bayes shrinkage,
/// sequential fatigue e-values, and concave Hill-saturation water-filling allocation.
pub fn evaluate_media_intelligence(
    inputs: &[MediaChannelInput],
    default_margin_cents: f64,
) -> MediaIntelligenceReport {
    if inputs.is_empty() {
        return MediaIntelligenceReport::default();
    }

    let def_margin = if default_margin_cents.is_finite() && default_margin_cents > 0.0 {
        default_margin_cents
    } else {
        DEFAULT_MARGIN_CENTS
    };

    let mut paid_group_counts = Vec::new();
    let mut all_group_counts = Vec::new();
    let mut total_paid_visits = 0_usize;
    let mut total_organic_visits = 0_usize;

    for inp in inputs {
        if inp.is_organic {
            total_organic_visits = total_organic_visits.saturating_add(inp.visits);
        } else {
            total_paid_visits = total_paid_visits.saturating_add(inp.visits);
        }
        if inp.mature_offers > 0 {
            let conv = inp.conversions_7d.min(inp.mature_offers);
            let pair = (conv as f64, (inp.mature_offers - conv) as f64);
            if !inp.is_organic {
                paid_group_counts.push(pair);
            }
            all_group_counts.push(pair);
        }
    }

    let group_counts = if paid_group_counts.is_empty() {
        &all_group_counts
    } else {
        &paid_group_counts
    };
    let prior = crate::empirical_bayes_beta_prior(
        group_counts,
        EB_ANCHOR_ALPHA,
        EB_ANCHOR_BETA,
        EB_MIN_KAPPA,
        EB_MAX_KAPPA,
    );

    let mut channels = Vec::with_capacity(inputs.len());
    for inp in inputs {
        let conv = inp.conversions_7d.min(inp.mature_offers);
        let conv_f = conv as f64;
        let fail_f = (inp.mature_offers - conv) as f64;

        let a_i = prior.alpha + conv_f;
        let b_i = prior.beta + fail_f;
        let n_i = a_i + b_i;
        let eb_conv_rate = if n_i.is_finite() && n_i > 0.0 {
            (a_i / n_i).clamp(0.0, 1.0)
        } else {
            prior.pooled_mean.clamp(0.0, 1.0)
        };

        let var = if n_i.is_finite() && n_i > 0.0 {
            eb_conv_rate * (1.0 - eb_conv_rate) / (n_i + 1.0)
        } else {
            0.0
        };
        let half = Z_95 * sanitize_nonneg(var).sqrt();
        let conv_lcb = (eb_conv_rate - half).clamp(0.0, eb_conv_rate);
        let conv_ucb = (eb_conv_rate + half).clamp(eb_conv_rate, 1.0);

        let econ_visits = if inp.mature_visits > 0 {
            inp.mature_visits
        } else {
            inp.visits
        };
        let claim_rate = if econ_visits > 0 {
            ((inp.mature_offers as f64) / (econ_visits as f64)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let net_contrib = sanitize_nonneg(inp.net_contribution_cents);
        let avg_margin = if conv_f > 0.0 && inp.net_contribution_cents.is_finite() {
            (inp.net_contribution_cents / conv_f).max(0.0)
        } else {
            def_margin
        };
        let shrunk_margin = sanitize_nonneg(
            (conv_f * avg_margin + MARGIN_SHRINK_WEIGHT * def_margin)
                / (conv_f + MARGIN_SHRINK_WEIGHT),
        );

        let raw_max_cpa_cents = if econ_visits > 0 {
            sanitize_nonneg(net_contrib / (econ_visits as f64))
        } else {
            0.0
        };
        let eb_max_cpa_cents = sanitize_nonneg(claim_rate * eb_conv_rate * shrunk_margin);
        let eb_max_cpa_lcb_cents = sanitize_nonneg(claim_rate * conv_lcb * shrunk_margin);
        let eb_max_cpa_ucb_cents = sanitize_nonneg(claim_rate * conv_ucb * shrunk_margin);

        let (fatigue_drop_pp, fatigue_e_value, fatigue_status) = evaluate_fatigue(
            inp.recent_visits,
            inp.recent_conversions,
            inp.prior_visits,
            inp.prior_conversions,
        );

        let action = if inp.is_organic {
            MediaAction::OrganicLeverage
        } else if inp.mature_offers < MIN_MATURE_OFFERS_FOR_ACTION {
            MediaAction::Explore
        } else if eb_max_cpa_lcb_cents >= SCALE_LCB_CPA_CENTS
            && fatigue_status != FatigueStatus::Fatigued
        {
            MediaAction::Scale
        } else if eb_max_cpa_ucb_cents < PAUSE_UCB_CPA_CENTS
            || fatigue_status == FatigueStatus::Fatigued
        {
            MediaAction::Pause
        } else {
            MediaAction::Hold
        };

        channels.push(MediaChannelScore {
            channel_id: inp.channel_id.clone(),
            creative_id: inp.creative_id.clone(),
            is_organic: inp.is_organic,
            visits: inp.visits,
            mature_offers: inp.mature_offers,
            conversions_7d: conv,
            raw_max_cpa_cents,
            eb_conv_rate,
            eb_max_cpa_cents,
            eb_max_cpa_lcb_cents,
            eb_max_cpa_ucb_cents,
            recommended_budget_share: 0.0,
            marginal_roi_cents: 0.0,
            fatigue_drop_pp,
            fatigue_e_value,
            fatigue_status,
            action,
        });
    }

    allocate_hill_budget(&mut channels, total_paid_visits);

    let total_visits = total_paid_visits.saturating_add(total_organic_visits);
    let zero_cac_share = if total_visits > 0 {
        ((total_organic_visits as f64) / (total_visits as f64)).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let organic_leverage_multiplier = (1.0 / (1.0 - zero_cac_share).max(0.1)).clamp(1.0, 10.0);

    let portfolio_eb_cpa_ceiling_cents = if total_paid_visits > 0 {
        let weighted: f64 = channels
            .iter()
            .filter(|c| !c.is_organic)
            .map(|c| c.eb_max_cpa_cents * (c.visits as f64))
            .sum();
        sanitize_nonneg(weighted / (total_paid_visits as f64))
    } else if total_visits > 0 {
        let weighted: f64 = channels
            .iter()
            .map(|c| c.eb_max_cpa_cents * (c.visits as f64))
            .sum();
        sanitize_nonneg(weighted / (total_visits as f64))
    } else {
        let sum: f64 = channels.iter().map(|c| c.eb_max_cpa_cents).sum();
        sanitize_nonneg(sum / (channels.len() as f64))
    };

    let budget_concentration_hhi = sanitize_nonneg(
        channels
            .iter()
            .map(|c| c.recommended_budget_share * c.recommended_budget_share)
            .sum::<f64>(),
    )
    .clamp(0.0, 1.0);

    let mut top_scale: Option<&MediaChannelScore> = None;
    let mut top_fatigued: Option<&MediaChannelScore> = None;
    for score in &channels {
        if score.action == MediaAction::Scale {
            let replace = top_scale.is_none_or(|best| {
                score
                    .recommended_budget_share
                    .total_cmp(&best.recommended_budget_share)
                    .then_with(|| {
                        score
                            .eb_max_cpa_lcb_cents
                            .total_cmp(&best.eb_max_cpa_lcb_cents)
                    })
                    .is_gt()
            });
            if replace {
                top_scale = Some(score);
            }
        }
        if score.fatigue_status == FatigueStatus::Fatigued {
            let replace = top_fatigued.is_none_or(|best| {
                score
                    .fatigue_e_value
                    .total_cmp(&best.fatigue_e_value)
                    .is_gt()
            });
            if replace {
                top_fatigued = Some(score);
            }
        }
    }

    let top_scale_channel = top_scale.map(|s| s.channel_id.clone());
    let top_fatigued_channel = top_fatigued.map(|s| s.channel_id.clone());

    MediaIntelligenceReport {
        channels,
        total_paid_visits,
        total_organic_visits,
        zero_cac_share,
        organic_leverage_multiplier,
        portfolio_eb_cpa_ceiling_cents,
        budget_concentration_hhi,
        top_scale_channel,
        top_fatigued_channel,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(
        channel_id: &str,
        creative_id: &str,
        is_organic: bool,
        funnel: (usize, usize, usize),
        net_contribution_cents: f64,
        windows: ((usize, usize), (usize, usize)),
    ) -> MediaChannelInput {
        MediaChannelInput {
            channel_id: channel_id.to_string(),
            creative_id: creative_id.to_string(),
            is_organic,
            visits: funnel.0,
            mature_visits: 0,
            mature_offers: funnel.1,
            conversions_7d: funnel.2,
            net_contribution_cents,
            recent_visits: windows.0 .0,
            recent_conversions: windows.0 .1,
            prior_visits: windows.1 .0,
            prior_conversions: windows.1 .1,
            intent_score: 0.5,
        }
    }

    #[test]
    fn eb_shrinkage_pulls_low_n_channel_toward_portfolio_mean() {
        let inputs = vec![
            channel(
                "paid_a",
                "c1",
                false,
                (120, 100, 15),
                18_000.0,
                ((0, 0), (0, 0)),
            ),
            channel(
                "paid_b",
                "c1",
                false,
                (120, 100, 15),
                18_000.0,
                ((0, 0), (0, 0)),
            ),
            channel(
                "paid_c",
                "c1",
                false,
                (120, 100, 15),
                18_000.0,
                ((0, 0), (0, 0)),
            ),
            channel(
                "noisy_new",
                "c2",
                false,
                (2, 2, 2),
                2_400.0,
                ((0, 0), (0, 0)),
            ),
        ];

        let report = evaluate_media_intelligence(&inputs, 800.0);
        let Some(noisy) = report.channels.iter().find(|c| c.channel_id == "noisy_new") else {
            assert!(report.channels.iter().any(|c| c.channel_id == "noisy_new"));
            return;
        };

        assert!(noisy.eb_conv_rate > 0.15 && noisy.eb_conv_rate < 0.5);
        assert_eq!(noisy.action, MediaAction::Explore);
        for c in &report.channels {
            assert!(c.eb_max_cpa_lcb_cents.is_finite());
            assert!(c.eb_max_cpa_cents.is_finite());
            assert!(c.eb_max_cpa_ucb_cents.is_finite());
            assert!(c.eb_max_cpa_lcb_cents <= c.eb_max_cpa_cents);
            assert!(c.eb_max_cpa_cents <= c.eb_max_cpa_ucb_cents);
        }
    }

    #[test]
    fn hill_water_filling_shares_sum_to_one_and_equalize_mroi() {
        let inputs = vec![
            channel(
                "search_brand",
                "headline_a",
                false,
                (200, 160, 40),
                96_000.0,
                ((80, 20), (80, 20)),
            ),
            channel(
                "social_video",
                "reel_b",
                false,
                (200, 160, 24),
                43_200.0,
                ((80, 12), (80, 12)),
            ),
            channel(
                "fatigued_display",
                "banner_old",
                false,
                (100, 80, 16),
                19_200.0,
                ((50, 2), (50, 14)),
            ),
            channel(
                "low_cpa_native",
                "native_c",
                false,
                (100, 100, 1),
                800.0,
                ((40, 0), (40, 1)),
            ),
            channel(
                "organic_seo",
                "guide",
                true,
                (300, 200, 50),
                100_000.0,
                ((80, 20), (80, 20)),
            ),
        ];

        let report = evaluate_media_intelligence(&inputs, 800.0);
        let share_sum: f64 = report
            .channels
            .iter()
            .map(|c| c.recommended_budget_share)
            .sum();
        assert!((share_sum - 1.0).abs() < 1e-4, "share_sum={share_sum}");
        assert!(report.budget_concentration_hhi > 0.0 && report.budget_concentration_hhi <= 1.0);
        assert_eq!(report.top_scale_channel.as_deref(), Some("search_brand"));
        assert_eq!(
            report.top_fatigued_channel.as_deref(),
            Some("fatigued_display")
        );

        let (Some(search), Some(social), Some(fatigued), Some(low_cpa), Some(organic)) = (
            report.channels.first(),
            report.channels.get(1),
            report.channels.get(2),
            report.channels.get(3),
            report.channels.get(4),
        ) else {
            assert_eq!(report.channels.len(), 5);
            return;
        };

        assert_eq!(search.action, MediaAction::Scale);
        assert_eq!(social.action, MediaAction::Scale);
        assert_eq!(fatigued.action, MediaAction::Pause);
        assert_eq!(low_cpa.action, MediaAction::Pause);
        assert_eq!(organic.action, MediaAction::OrganicLeverage);

        assert_eq!(organic.recommended_budget_share, 0.0);
        assert_eq!(organic.marginal_roi_cents, 0.0);
        assert_eq!(fatigued.recommended_budget_share, 0.0);
        assert_eq!(low_cpa.recommended_budget_share, 0.0);

        assert!(search.recommended_budget_share > social.recommended_budget_share);
        assert!(social.recommended_budget_share > 0.01 && search.recommended_budget_share < 0.99);
        let rel_diff = (search.marginal_roi_cents - social.marginal_roi_cents).abs()
            / search.marginal_roi_cents.max(1e-6);
        assert!(
            rel_diff < 1e-3,
            "mroi mismatch: {} vs {}",
            search.marginal_roi_cents,
            social.marginal_roi_cents
        );
    }

    #[test]
    fn sequential_fatigue_detector_flags_decay_and_ignores_stable() {
        let inputs = vec![
            channel(
                "decay_ch",
                "v1",
                false,
                (240, 200, 30),
                36_000.0,
                ((120, 6), (120, 24)),
            ),
            channel(
                "stable_ch",
                "v2",
                false,
                (240, 200, 47),
                56_400.0,
                ((120, 23), (120, 24)),
            ),
            channel(
                "improving_ch",
                "v3",
                false,
                (200, 150, 30),
                36_000.0,
                ((100, 20), (100, 10)),
            ),
            channel(
                "tiny_ch",
                "v4",
                false,
                (20, 15, 5),
                6_000.0,
                ((10, 0), (10, 5)),
            ),
        ];

        let report = evaluate_media_intelligence(&inputs, 800.0);
        let (Some(decay), Some(stable), Some(improving), Some(tiny)) = (
            report.channels.first(),
            report.channels.get(1),
            report.channels.get(2),
            report.channels.get(3),
        ) else {
            assert_eq!(report.channels.len(), 4);
            return;
        };

        assert_eq!(decay.fatigue_status, FatigueStatus::Fatigued);
        assert!(decay.fatigue_e_value >= 10.0);
        assert!(decay.fatigue_drop_pp <= -3.0);
        assert_eq!(decay.action, MediaAction::Pause);
        assert_eq!(report.top_fatigued_channel.as_deref(), Some("decay_ch"));

        assert_eq!(stable.fatigue_status, FatigueStatus::Fresh);
        assert!(stable.fatigue_e_value < 3.0);

        assert_eq!(improving.fatigue_status, FatigueStatus::Fresh);
        assert!(improving.fatigue_e_value < 1.0);
        assert!(improving.fatigue_drop_pp > 0.0);

        assert_eq!(tiny.fatigue_status, FatigueStatus::InsufficientData);
        assert_eq!(tiny.fatigue_e_value, 1.0);
        assert_eq!(tiny.fatigue_drop_pp, 0.0);
    }

    #[test]
    fn zero_cac_organic_leverage_bounds_and_empty_input_safety() {
        let empty = evaluate_media_intelligence(&[], f64::NAN);
        assert_eq!(empty, MediaIntelligenceReport::default());

        let organic_only = evaluate_media_intelligence(
            &[channel(
                "seo",
                "g",
                true,
                (500, 100, 20),
                20_000.0,
                ((0, 0), (0, 0)),
            )],
            -50.0,
        );
        assert_eq!(organic_only.zero_cac_share, 1.0);
        assert_eq!(organic_only.organic_leverage_multiplier, 10.0);
        assert_eq!(organic_only.budget_concentration_hhi, 0.0);

        let balanced = evaluate_media_intelligence(
            &[
                channel("seo", "g", true, (250, 50, 10), 10_000.0, ((0, 0), (0, 0))),
                channel(
                    "paid",
                    "a",
                    false,
                    (250, 50, 10),
                    10_000.0,
                    ((0, 0), (0, 0)),
                ),
            ],
            800.0,
        );
        assert!((balanced.zero_cac_share - 0.5).abs() < 1e-12);
        assert!((balanced.organic_leverage_multiplier - 2.0).abs() < 1e-12);

        let nonfinite = evaluate_media_intelligence(
            &[MediaChannelInput {
                channel_id: "weird".to_string(),
                creative_id: "x".to_string(),
                is_organic: false,
                visits: 10,
                mature_visits: 0,
                mature_offers: 5,
                conversions_7d: 99,
                net_contribution_cents: f64::INFINITY,
                recent_visits: 20,
                recent_conversions: 50,
                prior_visits: 20,
                prior_conversions: 50,
                intent_score: f64::NAN,
            }],
            f64::INFINITY,
        );
        let Some(weird) = nonfinite.channels.first() else {
            assert_eq!(nonfinite.channels.len(), 1);
            return;
        };
        assert_eq!(weird.conversions_7d, 5);
        assert!(weird.raw_max_cpa_cents.is_finite());
        assert!(weird.eb_max_cpa_cents.is_finite());
        assert!(weird.fatigue_e_value.is_finite());
        assert!(weird.recommended_budget_share.is_finite());
        assert!(weird.marginal_roi_cents.is_finite());
        assert_eq!(nonfinite.zero_cac_share, 0.0);
        assert_eq!(nonfinite.organic_leverage_multiplier, 1.0);
    }

    #[test]
    fn immature_visits_do_not_deflate_mature_unit_economics() {
        let base_input = MediaChannelInput {
            channel_id: "google".to_string(),
            creative_id: "exact".to_string(),
            is_organic: false,
            visits: 100,
            mature_visits: 100,
            mature_offers: 60,
            conversions_7d: 24,
            net_contribution_cents: 24_000.0,
            recent_visits: 50,
            recent_conversions: 12,
            prior_visits: 50,
            prior_conversions: 12,
            intent_score: 0.6,
        };
        let mut with_immature = base_input.clone();
        with_immature.visits = 160; // 60 fresh immature visits added

        let base_rep = evaluate_media_intelligence(&[base_input], 800.0);
        let imm_rep = evaluate_media_intelligence(&[with_immature], 800.0);

        let (Some(b), Some(m)) = (base_rep.channels.first(), imm_rep.channels.first()) else {
            assert_eq!(base_rep.channels.len(), 1);
            assert_eq!(imm_rep.channels.len(), 1);
            return;
        };
        assert_eq!(m.visits, 160);
        assert_eq!(imm_rep.total_paid_visits, 160);
        assert!((m.raw_max_cpa_cents - b.raw_max_cpa_cents).abs() < 1e-12);
        assert!((m.eb_max_cpa_cents - b.eb_max_cpa_cents).abs() < 1e-12);
        assert!((m.eb_max_cpa_lcb_cents - b.eb_max_cpa_lcb_cents).abs() < 1e-12);
    }

    #[test]
    fn hill_saturation_concavity_and_budget_conservation_property_test() {
        let mut seed = 0x9876_5432_10FE_DCBA_u64;
        let mut next_u64 = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };

        for trial in 0..100 {
            let num_channels = 2 + (trial % 4);
            let mut inputs = Vec::new();
            for c in 0..num_channels {
                let visits = 100 + (next_u64() % 900) as usize;
                let offers =
                    (visits as f64 * (0.5 + 0.4 * ((next_u64() % 1000) as f64 / 1000.0))) as usize;
                let conv = (offers as f64 * (0.05 + 0.25 * ((next_u64() % 1000) as f64 / 1000.0)))
                    as usize;
                inputs.push(channel(
                    &format!("ch_{c}"),
                    &format!("cr_{c}"),
                    false,
                    (visits, offers, conv),
                    (conv as f64) * 800.0,
                    ((50, 10), (50, 10)),
                ));
            }
            let report = evaluate_media_intelligence(&inputs, 800.0);
            if report.channels.is_empty() {
                continue;
            }
            let share_sum: f64 = report
                .channels
                .iter()
                .map(|c| c.recommended_budget_share)
                .sum();
            assert!(
                (share_sum - 1.0).abs() < 1e-4,
                "trial {trial}: share_sum={share_sum}"
            );
            for ch in &report.channels {
                assert!(ch.recommended_budget_share >= 0.0 && ch.recommended_budget_share <= 1.0);
                assert!(ch.marginal_roi_cents.is_finite() && ch.marginal_roi_cents >= 0.0);
            }
        }
    }
}
