export type OnboardingEventType =
  | 'preview_pattern_tapped'
  | 'result_heatmap_tapped'
  | 'result_details_toggled'
  | 'partner_link_shared'
  | 'offer_code_copied'
  | 'checkout_page_viewed';

type OnboardingMetaValue = string | number | boolean;

interface PendingOnboardingEvent {
  event_type: OnboardingEventType;
  meta?: Record<string, OnboardingMetaValue>;
}

const VISITOR_ID_KEY = 'orient_sleep_visitor_id';
const ATTEMPT_ID_KEY = 'orient_sleep_attempt_id';
const PENDING_EVENTS_KEY = 'orient_sleep_pending_events';
const MAX_PENDING_EVENTS = 6;
const MAX_META_KEYS = 8;
const MAX_META_KEY_LEN = 48;
const MAX_META_STRING_LEN = 120;

const VALID_EVENT_TYPES: ReadonlySet<string> = new Set<OnboardingEventType>([
  'preview_pattern_tapped',
  'result_heatmap_tapped',
  'result_details_toggled',
  'partner_link_shared',
  'offer_code_copied',
  'checkout_page_viewed',
]);

function isOnboardingEventType(value: unknown): value is OnboardingEventType {
  return typeof value === 'string' && VALID_EVENT_TYPES.has(value);
}

function readSessionId(key: string): string | null {
  try {
    const value = sessionStorage.getItem(key)?.trim() ?? '';
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function sanitizeMeta(
  meta?: Record<string, unknown>
): Record<string, OnboardingMetaValue> | undefined {
  if (!meta) return undefined;
  const out: Record<string, OnboardingMetaValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    const trimmedKey = key.trim();
    if (
      !trimmedKey ||
      trimmedKey.length > MAX_META_KEY_LEN ||
      trimmedKey === '__proto__' ||
      trimmedKey === 'constructor' ||
      trimmedKey === 'prototype'
    ) {
      continue;
    }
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

function readPendingEvents(): PendingOnboardingEvent[] {
  try {
    const raw = sessionStorage.getItem(PENDING_EVENTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const events: PendingOnboardingEvent[] = [];
    for (const item of parsed) {
      if (events.length >= MAX_PENDING_EVENTS) break;
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawType = rec['event_type'];
      if (!isOnboardingEventType(rawType)) continue;
      const rawMeta = rec['meta'];
      const cleanMeta =
        typeof rawMeta === 'object' && rawMeta !== null && !Array.isArray(rawMeta)
          ? sanitizeMeta(rawMeta as Record<string, unknown>)
          : undefined;
      events.push(cleanMeta ? { event_type: rawType, meta: cleanMeta } : { event_type: rawType });
    }
    return events;
  } catch {
    return [];
  }
}

function queuePendingEvent(entry: PendingOnboardingEvent): void {
  try {
    const existing = readPendingEvents();
    if (existing.length >= MAX_PENDING_EVENTS) return;
    existing.push(entry);
    sessionStorage.setItem(PENDING_EVENTS_KEY, JSON.stringify(existing));
  } catch {
    // ignore storage quota or private-mode errors
  }
}

function postOnboardingEvent(
  visitorId: string | null,
  attemptId: string | null,
  eventType: OnboardingEventType,
  meta?: Record<string, OnboardingMetaValue>
): void {
  if (typeof fetch !== 'function') return;
  const payload: {
    visitor_id: string | null;
    attempt_id: string | null;
    event_type: OnboardingEventType;
    meta?: Record<string, OnboardingMetaValue>;
  } = {
    visitor_id: visitorId,
    attempt_id: attemptId,
    event_type: eventType,
  };
  if (meta) {
    payload.meta = meta;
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
}

export function trackOnboardingEvent(
  eventType: OnboardingEventType,
  meta?: Record<string, string | number | boolean>
): void {
  try {
    const visitorId = readSessionId(VISITOR_ID_KEY);
    const attemptId = readSessionId(ATTEMPT_ID_KEY);
    const cleanMeta = sanitizeMeta(meta);
    if (!visitorId && !attemptId) {
      queuePendingEvent(
        cleanMeta ? { event_type: eventType, meta: cleanMeta } : { event_type: eventType }
      );
      return;
    }
    postOnboardingEvent(visitorId, attemptId, eventType, cleanMeta);
  } catch {
    // ignore storage, serialization, or fetch errors
  }
}

export function flushPendingOnboardingEvents(
  visitorId: string,
  attemptId?: string | null
): void {
  try {
    const cleanVisitorId = visitorId.trim();
    const cleanAttemptId = attemptId?.trim() || readSessionId(ATTEMPT_ID_KEY);
    if (!cleanVisitorId && !cleanAttemptId) return;
    const queued = readPendingEvents();
    if (queued.length === 0) return;
    try {
      sessionStorage.removeItem(PENDING_EVENTS_KEY);
    } catch {
      // ignore storage removal errors
    }
    const resolvedVisitorId = cleanVisitorId || null;
    const resolvedAttemptId = cleanAttemptId || null;
    for (const entry of queued) {
      postOnboardingEvent(resolvedVisitorId, resolvedAttemptId, entry.event_type, entry.meta);
    }
  } catch {
    // ignore storage, serialization, or fetch errors
  }
}

const LANDING_VIEW_KEY = 'orient_sleep_landing_view';

/**
 * Count one landing page view per browser session and ad. Sends the ad source and nothing that
 * identifies the visitor.
 */
export function recordLandingView(utmSource: string | null, attribution: string): void {
  try {
    if (sessionStorage.getItem(LANDING_VIEW_KEY) === attribution) return;
    sessionStorage.setItem(LANDING_VIEW_KEY, attribution);
    void fetch('/api/landing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ utm_source: utmSource }),
      keepalive: true,
    }).catch(() => {
      // counting must never block the page
    });
  } catch {
    // ignore private-mode storage errors
  }
}
