/**
 * Session storage that never throws. When the browser blocks or fills storage,
 * values live in memory until the page is reloaded, so the quiz still works.
 */
const memory = new Map<string, string>();

export const session = {
  getItem(key: string): string | null {
    const held = memory.get(key);
    if (held !== undefined) return held;
    try {
      return window.sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      window.sessionStorage.setItem(key, value);
      memory.delete(key);
    } catch {
      memory.set(key, value);
    }
  },
  removeItem(key: string): void {
    memory.delete(key);
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Blocked storage holds nothing to remove
    }
  },
};

const ATTEMPT_KEY = 'orient_sleep_attempt_id';
const PENDING_KEY = 'orient_sleep_pending_answers';
/** What the browser holds about one quiz attempt's result. */
const ATTEMPT_RESULT_KEYS = [
  'orient_sleep_brief',
  'orient_sleep_answers',
  PENDING_KEY,
  'orient_sleep_branch_key',
  'orient_sleep_step',
];

/**
 * Make `attemptId` the current attempt. A result saved for a different attempt
 * is dropped, so one attempt's code never sits beside another attempt's result;
 * the result page then loads the right one from the server.
 */
export function adoptAttempt(attemptId: string): void {
  if (!attemptId) return;
  if (session.getItem(ATTEMPT_KEY)?.trim() !== attemptId) {
    for (const key of ATTEMPT_RESULT_KEYS) session.removeItem(key);
  }
  session.setItem(ATTEMPT_KEY, attemptId);
}

const OFFER_KEY = 'orient_sleep_offer';

/**
 * Apply the server's word on `code` to the saved offer. A used code stays, marked
 * redeemed; an unknown one is dropped. A saved offer with another code is left alone.
 */
export function settleOffer(code: string, state: 'used' | 'unknown'): void {
  try {
    const offer = JSON.parse(session.getItem(OFFER_KEY) || 'null') as { code?: unknown } | null;
    if (typeof offer?.code !== 'string') return;
    if (offer.code.trim().toUpperCase() !== code.trim().toUpperCase()) return;
    if (state === 'unknown') session.removeItem(OFFER_KEY);
    else session.setItem(OFFER_KEY, JSON.stringify({ ...offer, redeemed: true }));
  } catch {
    // An unreadable offer is never shown
  }
}

/** False once the browser has moved to another attempt, so a late reply must be ignored. */
export function isCurrentAttempt(attemptId: string): boolean {
  return Boolean(attemptId) && session.getItem(ATTEMPT_KEY)?.trim() === attemptId;
}

/** True while an answer has not reached the server, so the server's result is for older answers. */
export function hasUnsavedAnswers(): boolean {
  return Boolean(session.getItem(PENDING_KEY));
}
