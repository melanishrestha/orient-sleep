export type OnboardingEventType =
  | 'preview_pattern_tapped'
  | 'result_heatmap_tapped'
  | 'result_details_toggled'
  | 'partner_link_shared'
  | 'offer_code_copied'
  | 'checkout_page_viewed';

type OnboardingMetaValue = string | number | boolean;

const VISITOR_ID_KEY = 'orient_sleep_visitor_id';
const ATTEMPT_ID_KEY = 'orient_sleep_attempt_id';
const MAX_META_KEYS = 8;
const MAX_META_STRING_LEN = 120;

function readSessionId(key: string): string | null {
  try {
    const value = sessionStorage.getItem(key)?.trim() ?? '';
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function sanitizeMeta(
  meta?: Record<string, OnboardingMetaValue>
): Record<string, OnboardingMetaValue> | undefined {
  if (!meta) return undefined;
  const out: Record<string, OnboardingMetaValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (typeof value === 'string') {
      out[trimmedKey] = value.slice(0, MAX_META_STRING_LEN);
      count += 1;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        out[trimmedKey] = value;
        count += 1;
      }
    } else if (typeof value === 'boolean') {
      out[trimmedKey] = value;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function trackOnboardingEvent(
  eventType: OnboardingEventType,
  meta?: Record<string, string | number | boolean>
): void {
  try {
    if (typeof fetch !== 'function') return;
    const visitorId = readSessionId(VISITOR_ID_KEY);
    const attemptId = readSessionId(ATTEMPT_ID_KEY);
    const cleanMeta = sanitizeMeta(meta);
    const payload: {
      visitor_id: string | null;
      attempt_id: string | null;
      event_type: OnboardingEventType;
      meta?: Record<string, string | number | boolean>;
    } = {
      visitor_id: visitorId,
      attempt_id: attemptId,
      event_type: eventType,
    };
    if (cleanMeta) {
      payload.meta = cleanMeta;
    }
    const body = JSON.stringify(payload);
    void fetch('/api/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {
      // swallow network errors so telemetry never blocks UI
    });
  } catch {
    // ignore storage, serialization, or fetch errors
  }
}
