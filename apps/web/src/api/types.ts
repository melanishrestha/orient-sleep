export interface QuizOption {
  index: number;
  label: string;
  short_tag: string;
}

export interface QuizQuestion {
  step_index: number;
  key: string;
  branch_key: string;
  eyebrow: string;
  title: string;
  subtitle?: string | null;
  options: QuizOption[];
}

export interface QuizSchemaResponse {
  quiz_version: string;
  total_steps: number;
  list_price_cents: number;
  discount_tiers_cents: number[];
  q1: QuizQuestion;
  q2_branches: Record<string, QuizQuestion>;
  shared_questions: QuizQuestion[];
}

export interface SleepBrief {
  headline: string;
  pattern_summary: string;
  physiology_insight: string;
  patch_value: string;
  tonight_experiment: string;
  advisor_question: string;
  curve_profile: string;
  result_source: 'claude' | 'rules_fallback';
  model_id: string;
}

export interface OfferSummary {
  offer_id: string;
  code: string;
  list_price_cents: number;
  discount_cents: number;
  final_price_cents: number;
  arm: 'random_holdout' | 'bandit';
  policy_version: string;
  propensity_score: number;
  is_retake_return: boolean;
  redeemed: boolean;
  email_status: string;
}

export interface ConfigResponse {
  quiz_version: string;
  list_price_cents: number;
  discount_tiers_cents: number[];
  email_live: boolean;
  ai_live: boolean;
  checkout_mode: string;
}
