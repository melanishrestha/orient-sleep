import {
  timingSafeEqualStr,
  verifyStripeWebhookSignature,
  verifySvixSignature,
} from "./crypto";
import {
  applyCode,
  buildRealReport,
  buildRealReportEntry,
  buildTeamIntelligence,
  bumpStripeWebhookHealth,
  claimOffer,
  completeCheckout,
  exportRealVisitors,
  generateOrGetResult,
  getOrderReceiptByStripeSession,
  getSyntheticExtraBatches,
  handleResendWebhook,
  HttpError,
  incrementSyntheticExtraBatches,
  prepareStripeCheckoutOffer,
  MAX_SYNTHETIC_EXTRA_BATCHES,
  PRIOR_POLICY_VERSION,
  QUIZ_VERSION,
  realVisitorXRay,
  recordAnswer,
  recordLandingView,
  recordOnboardingEvent,
  recordStripeTestOrder,
  refitAndPersistRealPolicy,
  registerRealReportInvalidator,
  searchRealVisitors,
  sendDueReminders,
  startVisit,
  SYNTHETIC_BUCKET_MS,
  TEST_PRICE_CENTS,
  unsubscribeByToken,
} from "./db";
import {
  channelLabel,
  containsEmailMarker,
  createStripeTestCheckoutSession,
  fetchStripeTestCheckoutSession,
  isAiLive,
  isEmailLive,
  type SrmState,
  UpstreamHttpError,
  writeTeamExecutiveMemo,
} from "./integrations";
import { type EngineReport, MIN_SAMPLE, type PublishedReport, publishReport } from "./rates";
import { verdictInputFingerprint, writeTeamVerdict } from "./verdict";
import { callWasm, getCachedQuizSchema, WasmDispatchError } from "./wasm";

interface SecretBindings {
  RESEND_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  RESEND_WEBHOOK_SECRET?: string;
  STRIPE_TEST_SECRET_KEY?: string;
  STRIPE_TEST_WEBHOOK_SECRET?: string;
  TEAM_KEY?: string;
  INVITE?: string;
  RELEASE_ID?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
}

type WorkerEnv = Env & SecretBindings;
type CheckoutMode = "stripe-test" | "test_builtin" | "misconfigured";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const SPA_CSP =
  "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https://challenges.cloudflare.com; object-src 'none'; connect-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const HSTS_HEADER = "max-age=31536000; includeSubDomains";

const ALLOWED_ONBOARDING_EVENTS = new Set<string>([
  "preview_pattern_tapped",
  "result_heatmap_tapped",
  "result_details_toggled",
  "partner_link_shared",
  "offer_code_copied",
  "checkout_page_viewed",
]);

interface SyntheticReportEntry {
  report: PublishedReport;
  bodyJson: string;
}

interface VerdictCacheEntry {
  hash: string;
  scope: "real" | "synthetic";
  generatedAt: number;
  bodyJson: string;
  cachedAt: number;
}

interface SpaShellEntry {
  html: string;
  etag: string;
  contentType: string;
  linkHeader: string;
}

const SYNTHETIC_CACHE = new Map<string, SyntheticReportEntry>();
const SYNTHETIC_INFLIGHT = new Map<string, Promise<SyntheticReportEntry>>();
const SYNTHETIC_VISITORS_CACHE = new Map<string, string>();
const SYNTHETIC_XRAY_CACHE = new Map<string, string>();
const VERDICT_CACHE = new Map<string, VerdictCacheEntry>();
const VERDICT_INFLIGHT = new Map<string, Promise<{ generatedAt: number; bodyJson: string }>>();
const VERDICT_SYNTHETIC_TTL_MS = 60 * 60_000;
const VERDICT_REAL_TTL_MS = 5 * 60_000;
let cachedSpaShell: SpaShellEntry | null = null;

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function clearRealVerdictCache(): void {
  for (const [k, entry] of VERDICT_CACHE.entries()) {
    if (entry.scope === "real") VERDICT_CACHE.delete(k);
  }
}

registerRealReportInvalidator(clearRealVerdictCache);

function getDefaultCache(): Cache | null {
  try {
    const store = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    return store ?? null;
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function edgeCacheVersion(env: WorkerEnv): string {
  const releaseId = encodeURIComponent(env.RELEASE_ID || "orient-v2-wasm");
  let schemaHash = "no-schema";
  try {
    schemaHash = fnv1aHex(getCachedQuizSchema().etag);
  } catch {
    schemaHash = "no-schema";
  }
  return `${releaseId}-${schemaHash}`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const stripWeak = (tag: string) => tag.replace(/^W\//, "");
  const target = stripWeak(etag.trim());
  const tokens = trimmed.match(/(?:W\/)?"(?:\\.|[^"\\])*"/g);
  if (!tokens) return stripWeak(trimmed) === target;
  return tokens.some((token) => stripWeak(token) === target);
}

function currentSyntheticBucketMs(): number {
  return Math.floor(Date.now() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
}

function scheduleBg(ctx: ExecutionContext | undefined, task: Promise<unknown>): void {
  const guarded = task.catch((err) => {
    console.warn(
      JSON.stringify({
        event: "bg_task_failed",
        error_type: err instanceof Error ? err.name : typeof err,
      })
    );
  });
  if (ctx) ctx.waitUntil(guarded);
}

function buildSyntheticReportEntry(bucketMs: number, extraBatches: number): SyntheticReportEntry {
  const report = publishReport(
    callWasm<EngineReport>("synthetic_report", {
      now_ms: bucketMs,
      extra_batches: extraBatches,
    })
  );
  const policy = report.bandit_comparison.policy_history.at(-1);
  const fresh: PublishedReport = {
    ...report,
    // The next step past the last batch starts the simulation over.
    simulation: { batches: extraBatches, max_batches: MAX_SYNTHETIC_EXTRA_BATCHES },
    telemetry: {
      email_counts: { sent: 0, preview: 0, failed: 0, queued: 0, suppressed: 0 },
      policy_version: policy?.policy_version ?? PRIOR_POLICY_VERSION,
      policy_updated_at: policy?.timestamp_ms ?? null,
      refit_gate: null,
      stripe_webhooks: [],
    },
  };
  return { report: fresh, bodyJson: JSON.stringify(fresh) };
}

async function getCachedSyntheticReportEntry(
  env: WorkerEnv,
  ctx: ExecutionContext | undefined,
  extraBatches: number
): Promise<SyntheticReportEntry> {
  const bucketMs = currentSyntheticBucketMs();
  const key = `${bucketMs}:${extraBatches}`;
  const hit = SYNTHETIC_CACHE.get(key);
  if (hit) return hit;

  const inflight = SYNTHETIC_INFLIGHT.get(key);
  if (inflight) return inflight;

  const promise = (async (): Promise<SyntheticReportEntry> => {
    const cacheUrl = `https://cache.orientsleep.internal/synthetic-report/${edgeCacheVersion(env)}/${bucketMs}/${extraBatches}`;
    const edgeCache = getDefaultCache();
    if (edgeCache) {
      try {
        const edgeHit = await edgeCache.match(cacheUrl);
        if (edgeHit) {
          const bodyJson = await edgeHit.text();
          const report = JSON.parse(bodyJson) as PublishedReport;
          const entry = { report, bodyJson };
          setBoundedMap(SYNTHETIC_CACHE, key, entry, 2);
          return entry;
        }
      } catch {
        // Ignore Cache API read failures and fall through to WASM compute.
      }
    }

    const fresh = buildSyntheticReportEntry(bucketMs, extraBatches);
    setBoundedMap(SYNTHETIC_CACHE, key, fresh, 2);
    if (edgeCache) {
      scheduleBg(
        ctx,
        edgeCache.put(
          cacheUrl,
          new Response(fresh.bodyJson, {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "public, max-age=3600",
            },
          })
        )
      );
    }
    return fresh;
  })().finally(() => {
    SYNTHETIC_INFLIGHT.delete(key);
  });

  SYNTHETIC_INFLIGHT.set(key, promise);
  return promise;
}

function getCachedSyntheticVisitorsJson(extraBatches: number, query: string): string {
  const bucketMs = currentSyntheticBucketMs();
  const key = `${bucketMs}:${extraBatches}:${query}`;
  const hit = SYNTHETIC_VISITORS_CACHE.get(key);
  if (hit !== undefined) return hit;
  const bodyJson = JSON.stringify(
    callWasm("synthetic_visitors", { now_ms: bucketMs, extra_batches: extraBatches, query })
  );
  setBoundedMap(SYNTHETIC_VISITORS_CACHE, key, bodyJson, 16);
  return bodyJson;
}

function getCachedSyntheticXRayJson(extraBatches: number, email: string): string {
  const bucketMs = currentSyntheticBucketMs();
  const key = `${bucketMs}:${extraBatches}:${email.trim().toLowerCase()}`;
  const hit = SYNTHETIC_XRAY_CACHE.get(key);
  if (hit !== undefined) return hit;
  const bodyJson = JSON.stringify(
    callWasm("synthetic_xray", { now_ms: bucketMs, extra_batches: extraBatches, email })
  );
  setBoundedMap(SYNTHETIC_XRAY_CACHE, key, bodyJson, 32);
  return bodyJson;
}

function hydrateVerdictGeneratedAt(bodyJson: string, cachedAtGen: number, reportGen: number): string {
  if (cachedAtGen === reportGen) return bodyJson;
  try {
    const parsed = JSON.parse(bodyJson) as Record<string, unknown>;
    parsed["generated_at"] = reportGen;
    return JSON.stringify(parsed);
  } catch {
    return bodyJson;
  }
}

async function getCachedTeamVerdictResponse(
  env: WorkerEnv,
  ctx: ExecutionContext | undefined,
  scope: "real" | "synthetic",
  report: PublishedReport
): Promise<Response> {
  if (!isAiLive(env)) {
    return jsonResponse(await writeTeamVerdict(env, scope, report));
  }
  const fpHash = await sha256Hex(verdictInputFingerprint(env, scope, report));
  const cacheKey = `${scope}:${fpHash}`;
  const ttlMs = scope === "synthetic" ? VERDICT_SYNTHETIC_TTL_MS : VERDICT_REAL_TTL_MS;
  const now = Date.now();

  const memHit = VERDICT_CACHE.get(cacheKey);
  if (memHit && now - memHit.cachedAt < ttlMs) {
    return rawJsonResponse(hydrateVerdictGeneratedAt(memHit.bodyJson, memHit.generatedAt, report.generated_at));
  }

  const inflight = VERDICT_INFLIGHT.get(cacheKey);
  if (inflight) {
    const shared = await inflight;
    return rawJsonResponse(hydrateVerdictGeneratedAt(shared.bodyJson, shared.generatedAt, report.generated_at));
  }

  const promise = (async (): Promise<{ generatedAt: number; bodyJson: string }> => {
    const edgeUrl = `https://cache.orientsleep.internal/team-verdict/${edgeCacheVersion(env)}/${scope}/${fpHash}`;
    const d1Key = scope === "synthetic" ? "verdict_cache_synthetic" : "verdict_cache_real";
    const edgeCache = getDefaultCache();

    if (edgeCache) {
      try {
        const hit = await edgeCache.match(edgeUrl);
        if (hit) {
          const cached = JSON.parse(await hit.text()) as { hash?: string; payload?: Record<string, unknown> };
          if (cached.hash === fpHash && isRecord(cached.payload) && cached.payload["source"] === "claude") {
            cached.payload["generated_at"] = report.generated_at;
            const bodyJson = JSON.stringify(cached.payload);
            setBoundedMap(
              VERDICT_CACHE,
              cacheKey,
              { hash: fpHash, scope, generatedAt: report.generated_at, bodyJson, cachedAt: Date.now() },
              16
            );
            return { generatedAt: report.generated_at, bodyJson };
          }
        }
      } catch {
        // Ignore Cache API errors and check D1.
      }
    }

    try {
      const row = await env.DB.prepare("SELECT value_json, updated_at FROM v2_runtime_state WHERE key = ?1")
        .bind(d1Key)
        .first<{ value_json: string; updated_at: number }>();
      if (row?.value_json && Date.now() - row.updated_at < ttlMs) {
        const cached = JSON.parse(row.value_json) as { hash?: string; payload?: Record<string, unknown> };
        if (cached.hash === fpHash && isRecord(cached.payload) && cached.payload["source"] === "claude") {
          cached.payload["generated_at"] = report.generated_at;
          const bodyJson = JSON.stringify(cached.payload);
          setBoundedMap(
            VERDICT_CACHE,
            cacheKey,
            { hash: fpHash, scope, generatedAt: report.generated_at, bodyJson, cachedAt: Date.now() },
            16
          );
          if (edgeCache) {
            scheduleBg(
              ctx,
              edgeCache.put(
                edgeUrl,
                new Response(row.value_json, {
                  headers: {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": `public, max-age=${Math.floor(ttlMs / 1000)}`,
                  },
                })
              )
            );
          }
          return { generatedAt: report.generated_at, bodyJson };
        }
      }
    } catch {
      // Ignore D1 cache read errors and compute fresh verdict.
    }

    const fresh = await writeTeamVerdict(env, scope, report);
    const bodyJson = JSON.stringify(fresh);
    if (fresh.source === "claude") {
      const envelope = JSON.stringify({ hash: fpHash, payload: fresh });
      const tsNow = Date.now();
      setBoundedMap(VERDICT_CACHE, cacheKey, { hash: fpHash, scope, generatedAt: fresh.generated_at, bodyJson, cachedAt: tsNow }, 16);
      if (edgeCache) {
        scheduleBg(
          ctx,
          edgeCache.put(
            edgeUrl,
            new Response(envelope, {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": `public, max-age=${Math.floor(ttlMs / 1000)}`,
              },
            })
          )
        );
      }
      scheduleBg(
        ctx,
        env.DB.prepare(
          `INSERT INTO v2_runtime_state (key, value_json, updated_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
        )
          .bind(d1Key, envelope, tsNow)
          .run()
      );
    }
    return { generatedAt: fresh.generated_at, bodyJson };
  })().finally(() => {
    VERDICT_INFLIGHT.delete(cacheKey);
  });

  VERDICT_INFLIGHT.set(cacheKey, promise);
  const res = await promise;
  return rawJsonResponse(hydrateVerdictGeneratedAt(res.bodyJson, res.generatedAt, report.generated_at));
}

function extractEarlyHintLinks(html: string): string {
  const hints: string[] = [];
  const jsRe = /<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = jsRe.exec(html)) !== null && hints.length < 4) {
    hints.push(`<${m[1]}>; rel=modulepreload; crossorigin`);
  }
  const cssRe = /<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/assets\/[^"]+\.css)"[^>]*>/gi;
  while ((m = cssRe.exec(html)) !== null && hints.length < 6) {
    hints.push(`<${m[1]}>; rel=preload; as=style; crossorigin`);
  }
  return hints.join(", ");
}

function effectiveCheckoutMode(env: WorkerEnv): CheckoutMode {
  const configured = String(env.CHECKOUT_MODE || "stripe-test").trim().toLowerCase();
  return configured === "stripe-test" || configured === "test_builtin" ? configured : "misconfigured";
}

function assertCheckoutConfigured(mode: CheckoutMode): void {
  if (mode === "misconfigured") {
    throw new HttpError(503, "Checkout is unavailable. No charge was made.", "checkout_misconfigured");
  }
}

function withSecurityHeaders(res: Response, csp: string): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  headers.set("Content-Security-Policy", csp);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function withTransportSecurity(res: Response, isHttps: boolean, isHead = false): Response {
  const needsHeadStrip = isHead && res.body !== null;
  if (!isHttps && !needsHeadStrip) return res;
  const headers = new Headers(res.headers);
  if (isHttps) headers.set("Strict-Transport-Security", HSTS_HEADER);
  if (needsHeadStrip) {
    res.body?.cancel().catch(() => {});
    return new Response(null, { status: res.status, statusText: res.statusText, headers });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function rawJsonResponse(
  bodyJson: string,
  status = 200,
  extraHeaders?: Record<string, string>,
  isHead = false
): Response {
  return new Response(isHead ? null : bodyJson, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": API_CSP,
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
  isHead = false
): Response {
  return rawJsonResponse(JSON.stringify(body), status, extraHeaders, isHead);
}

function decodeUriParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Malformed URL parameter encoding.", "bad_request");
  }
}

const utf8Decoder = new TextDecoder();

async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
  const contentLen = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new HttpError(413, "Request payload too large.", "payload_too_large");
  }
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Request payload too large.", "payload_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return "";
  if (chunks.length === 1) return utf8Decoder.decode(chunks[0]!);
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(combined);
}

async function readJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  request: Request,
  maxBytes = 65_536
): Promise<T> {
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0]?.trim().toLowerCase() || "";
  if (contentType === "application/x-www-form-urlencoded" || contentType === "multipart/form-data") {
    throw new HttpError(415, "Content-Type must be application/json.", "unsupported_media_type");
  }
  const text = await readTextLimited(request, maxBytes);
  if (!text.trim()) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON request body.", "bad_request");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON body must be an object.", "bad_request");
  }
  return parsed as T;
}

function readOptionalString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (val === undefined || val === null) return "";
  if (typeof val !== "string") {
    throw new HttpError(400, `Field '${key}' must be a string.`, "bad_request");
  }
  return val;
}

/** One rule for every team route: a missing scope means Simulated, and anything unrecognised is refused. */
function readTeamScope(raw: string | null | undefined): "real" | "synthetic" {
  const scope = (raw ?? "").trim().toLowerCase();
  if (scope === "real") return "real";
  if (scope === "" || scope === "synthetic") return "synthetic";
  throw new HttpError(400, "Scope must be 'real' or 'synthetic'.", "bad_request");
}

// Existing action clients omit scope. An explicit simulation must never act on live people.
function requireLiveAction(url: URL, body: Record<string, unknown>) {
  if ((url.searchParams.has("scope") && readTeamScope(url.searchParams.get("scope")) !== "real") ||
      ("scope" in body && readTeamScope(readOptionalString(body, "scope")) !== "real")) {
    throw new HttpError(400, "This action requires live scope.", "bad_request");
  }
}

function readRequiredString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== "string" || !val.trim()) {
    throw new HttpError(400, `Field '${key}' must be a non-empty string.`, "bad_request");
  }
  return val;
}

function readOptionalNullableString(body: Record<string, unknown>, key: string): string | null {
  const val = body[key];
  if (val === undefined || val === null) return null;
  if (typeof val !== "string") {
    throw new HttpError(400, `Field '${key}' must be a string.`, "bad_request");
  }
  return val;
}

function readAttributionField(body: Record<string, unknown>, key: string, maxLength: number): string | null {
  const val = readOptionalNullableString(body, key);
  if (val === null) return null;
  return containsEmailMarker(val) ? "redacted" : val.trim().slice(0, maxLength);
}

function readRequiredNonNegativeInt(body: Record<string, unknown>, key: string): number {
  const val = body[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new HttpError(400, `Field '${key}' must be a non-negative integer.`, "bad_request");
  }
  return val;
}

function readOptionalNumber(body: Record<string, unknown>, key: string): number | null {
  const val = body[key];
  if (val === undefined || val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new HttpError(400, `Field '${key}' must be a finite number.`, "bad_request");
  }
  return val;
}

function readOptionalBoolean(body: Record<string, unknown>, key: string): boolean {
  const val = body[key];
  if (val === undefined || val === null) return false;
  if (typeof val !== "boolean") {
    throw new HttpError(400, `Field '${key}' must be a boolean.`, "bad_request");
  }
  return val;
}

async function checkRateLimit(limiter: RateLimit | undefined, key: string, message: string): Promise<void> {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, message, "rate_limited");
}

async function verifyTeamAccess(request: Request, env: WorkerEnv, clientIp: string): Promise<void> {
  await checkRateLimit(env.REQUESTS, `team:${clientIp}`, "Too many team requests. Please wait a moment.");
  const expected = env.TEAM_KEY?.trim() ?? "";
  if (!expected) {
    const reqHostname = new URL(request.url).hostname.toLowerCase();
    const isStrictLocal =
      (reqHostname === "localhost" || reqHostname === "127.0.0.1") &&
      !request.headers.get("CF-Connecting-IP");
    if (!isStrictLocal) {
      throw new HttpError(503, "TEAM_KEY is not configured.", "team_key_unconfigured");
    }
    return;
  }
  const auth = (request.headers.get("Authorization") || "").trim();
  const bearer = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "").trim() : "";
  const supplied = bearer || (request.headers.get("X-Team-Key") || "").trim();
  if (!(await timingSafeEqualStr(supplied, expected))) {
    throw new HttpError(401, "Valid TEAM_KEY Bearer token required.", "unauthorized");
  }
}

function verifySameOriginIfPresent(request: Request, url: URL, publicOrigin: string): void {
  const secFetchSite = (request.headers.get("Sec-Fetch-Site") || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw new HttpError(403, "Cross-origin POST blocked.", "origin_forbidden");
  }
  const rawOrigin = request.headers.get("Origin")?.trim() || "";
  if (!rawOrigin) return;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new HttpError(403, "Cross-origin POST blocked.", "origin_forbidden");
  }
  const normalizedOrigin = parsed.origin.toLowerCase();
  if (!normalizedOrigin || normalizedOrigin === "null") {
    throw new HttpError(403, "Cross-origin POST blocked.", "origin_forbidden");
  }
  const allowed = new Set<string>([
    url.origin.toLowerCase(),
    "https://orientsleep.com",
    "https://www.orientsleep.com",
  ]);
  if (publicOrigin) {
    try {
      const pub = new URL(publicOrigin).origin.toLowerCase();
      if (pub && pub !== "null") allowed.add(pub);
    } catch {
      // Ignore malformed PUBLIC_ORIGIN override.
    }
  }
  if (allowed.has(normalizedOrigin)) return;

  const reqHost = url.hostname.toLowerCase();
  const isLocalReq = reqHost === "localhost" || reqHost === "127.0.0.1";
  const originHost = parsed.hostname.toLowerCase();
  if (
    isLocalReq &&
    parsed.protocol === "http:" &&
    (originHost === "localhost" || originHost === "127.0.0.1")
  ) {
    return;
  }

  throw new HttpError(403, "Cross-origin POST blocked.", "origin_forbidden");
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return String(v);
  let s = String(v);
  if (/^[\t\r\n ]*[=+\-@]/.test(s)) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function toCsv(rows: Array<Record<string, unknown>>, cols: string[]): string {
  const lines = [cols.join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => csvEscape(row[c])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function buildTeamMemoSummary(scope: "real" | "synthetic", report: Record<string, unknown>) {
  const rawKpis = report["kpis"];
  const kpis: Record<string, unknown> = isRecord(rawKpis) ? rawKpis : {};

  const rawLeaderboard = report["intent_leaderboard"];
  const leaderboard = Array.isArray(rawLeaderboard) ? rawLeaderboard : [];
  const groupN = new Map<string, number>();
  const groupKey = (row: Record<string, unknown>) => `${row["question_key"]}:${row["branch_key"]}`;
  for (const item of leaderboard) {
    if (isRecord(item)) groupN.set(groupKey(item), (groupN.get(groupKey(item)) ?? 0) + Number(item["mature_random_n"]));
  }
  const parsedSignals: Array<{ label: string; lift_pp: number; significant: boolean }> = [];
  for (const item of leaderboard) {
    if (!isRecord(item)) continue;
    const matureN = Number(item["mature_random_n"]);
    if (!(matureN >= MIN_SAMPLE && (groupN.get(groupKey(item)) ?? 0) - matureN >= MIN_SAMPLE)) continue;
    const rawShortTag = item["short_tag"];
    const rawAnswerLabel = item["answer_label"];
    const rawQuestionKey = item["question_key"];
    const shortTag = typeof rawShortTag === "string" ? rawShortTag.trim() : "";
    const answerLabel = typeof rawAnswerLabel === "string" ? rawAnswerLabel.trim() : "";
    const questionKey = typeof rawQuestionKey === "string" ? rawQuestionKey.trim() : "";
    const label = shortTag || answerLabel || questionKey;
    if (!label) continue;
    const rawLift = item["lift_pp"];
    if (typeof rawLift !== "number" || !Number.isFinite(rawLift)) continue;
    const lift_pp = rawLift;
    const significant = item["fdr_significant"] === true;
    parsedSignals.push({ label, lift_pp, significant });
  }
  parsedSignals.sort((a, b) => {
    if (a.significant !== b.significant) return a.significant ? -1 : 1;
    return b.lift_pp - a.lift_pp;
  });
  const top_signals = parsedSignals.slice(0, 5);

  const rawKpiLift = kpis["bandit_lift_cents"];
  const bandit_lift_cents = typeof rawKpiLift === "number" && Number.isFinite(rawKpiLift) ? rawKpiLift : 0;
  const comparison = isRecord(report["bandit_comparison"]) ? report["bandit_comparison"] : {};
  const lift_readable = ["bandit", "random_holdout"].every((arm) => {
    const metrics = comparison[arm];
    return isRecord(metrics) && Number(metrics["mature_offers"]) >= MIN_SAMPLE;
  });
  const rawSrm = report["srm"];
  const srmState = (key: string): SrmState => {
    const split = isRecord(rawSrm) ? rawSrm[key] : null;
    const status = isRecord(split) ? split["status"] : null;
    return status === "passed" || status === "failed" ? status : "pending";
  };
  const srm = { arm_split: srmState("arm_split"), random_price_split: srmState("random_price_split") };
  const armSeqAlert = isRecord(rawSrm) && isRecord(rawSrm["arm_sequential"]) && rawSrm["arm_sequential"]["alert"] === true;
  const priceSeqAlert = isRecord(rawSrm) && isRecord(rawSrm["price_sequential"]) && rawSrm["price_sequential"]["alert"] === true;
  const intelUnsafe = isRecord(report["intelligence"]) && report["intelligence"]["sequential_srm_safe"] === false;
  const sequential_srm_alert = armSeqAlert || priceSeqAlert || intelUnsafe;

  const rawFunnel = report["funnel_dropoff"];
  const rawSteps = isRecord(rawFunnel) ? rawFunnel["steps"] : null;
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  let top_drop_step = "";
  let worstRate = 0;
  let worstDropped = 0;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const rawRate = step["dropoff_rate"];
    const dropoffRate = typeof rawRate === "number" && Number.isFinite(rawRate) ? rawRate : 0;
    const rawDropped = step["dropped"];
    const dropped = typeof rawDropped === "number" && Number.isFinite(rawDropped) ? rawDropped : 0;
    if (dropped <= 0 || dropoffRate <= 0 || !(Number(step["answered"]) + dropped >= MIN_SAMPLE)) continue;
    if (dropoffRate > worstRate || (dropoffRate === worstRate && dropped > worstDropped)) {
      worstRate = dropoffRate;
      worstDropped = dropped;
      const rawStepIdx = step["step_index"];
      const stepNum = typeof rawStepIdx === "number" && Number.isInteger(rawStepIdx) ? rawStepIdx + 1 : null;
      const rawQKey = step["question_key"];
      const qKey = typeof rawQKey === "string" ? rawQKey.trim() : "";
      const cleanKey = qKey.replace(/^q\d+_/, "").replaceAll("_", " ").trim();
      const rawTitle = step["title"];
      const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
      const stepLabel =
        stepNum !== null && cleanKey
          ? `Q${stepNum} ${cleanKey}`
          : qKey || (stepNum !== null ? `Q${stepNum}` : title || "quiz step");
      top_drop_step = `${stepLabel} (${(dropoffRate * 100).toFixed(1)}% drop)`;
    }
  }

  type ParsedAdRow = {
    label: string;
    visits: number;
    max_cac_cents: number;
    is_zero_cac: boolean;
    action: string;
    mature: boolean;
  };
  const rawAds = report["ad_attribution"];
  const adRows = Array.isArray(rawAds) ? rawAds : [];
  let totalAdVisits = 0;
  let zeroCacVisits = 0;
  const parsedAds: ParsedAdRow[] = [];
  for (const row of adRows) {
    if (!isRecord(row)) continue;
    const rawSource = row["source"];
    const source = typeof rawSource === "string" ? rawSource.trim() : "";
    const rawCampaign = row["campaign"];
    const campaign = typeof rawCampaign === "string" ? rawCampaign.trim() : "";
    const rawAdId = row["ad_id"];
    const adId = typeof rawAdId === "string" ? rawAdId.trim() : "";

    const rawVisitsVal = row["visits"] !== undefined ? row["visits"] : row["visitors"];
    const visits =
      typeof rawVisitsVal === "number" && Number.isFinite(rawVisitsVal) && rawVisitsVal > 0
        ? rawVisitsVal
        : 0;

    const sourceLower = source.toLowerCase();
    const rawIsZeroCac = row["is_zero_cac"];
    const is_zero_cac =
      typeof rawIsZeroCac === "boolean"
        ? rawIsZeroCac
        : sourceLower === "referral" || sourceLower === "direct" || sourceLower === "organic";

    const rawMaxCac = row["max_cac_cents"];
    const max_cac_cents =
      typeof rawMaxCac === "number" && Number.isFinite(rawMaxCac)
        ? Math.max(0, Math.round(rawMaxCac))
        : 0;

    const rawAction = row["channel_action"];
    const action =
      typeof rawAction === "string" && rawAction.trim()
        ? rawAction.trim().toLowerCase()
        : is_zero_cac
          ? "organic"
          : "hold";

    totalAdVisits += visits;
    if (is_zero_cac) zeroCacVisits += visits;

    const detail = [campaign, adId].find((part) => part && part.toLowerCase() !== "none") ?? "";
    const label = channelLabel(source || "direct", detail);

    const mature = Number(row["mature_offers"]) >= MIN_SAMPLE;
    parsedAds.push({ label, visits, max_cac_cents, is_zero_cac, action, mature });
  }

  const zero_cac_share_pct =
    totalAdVisits > 0 ? Math.round((zeroCacVisits / totalAdVisits) * 1000) / 10 : 0;

  let bestRow: ParsedAdRow | null = null;
  for (const ad of parsedAds) {
    if (!ad.mature || ad.visits <= 0 || ad.max_cac_cents <= 0 || (ad.action !== "scale" && ad.action !== "organic")) continue;
    if (
      bestRow === null ||
      ad.max_cac_cents > bestRow.max_cac_cents ||
      (ad.max_cac_cents === bestRow.max_cac_cents && ad.visits > bestRow.visits)
    ) {
      bestRow = ad;
    }
  }
  const best_ad: { label: string; max_cac_cents: number; action: string } | null = bestRow
    ? { label: bestRow.label, max_cac_cents: bestRow.max_cac_cents, action: bestRow.action }
    : null;

  let worstRow: ParsedAdRow | null = null;
  for (const ad of parsedAds) {
    if (!ad.mature || ad.action !== "pause") continue;
    if (
      worstRow === null ||
      ad.max_cac_cents < worstRow.max_cac_cents ||
      (ad.max_cac_cents === worstRow.max_cac_cents && ad.visits > worstRow.visits)
    ) {
      worstRow = ad;
    }
  }
  const worst_ad: { label: string; max_cac_cents: number; action: string } | null = worstRow
    ? { label: worstRow.label, max_cac_cents: worstRow.max_cac_cents, action: worstRow.action }
    : null;

  const rawOnboarding = isRecord(rawFunnel) ? rawFunnel["onboarding_summary"] : null;
  let onboarding:
    | {
        median_quiz_seconds: number;
        biggest_macro_leak_label: string;
        biggest_macro_leak_drop_pct: number;
        biggest_drop_step: string;
        biggest_drop_rate: number;
        slowest_step: string;
        slowest_step_seconds: number;
        highest_signal_question: string;
        highest_signal_bits: number;
        lowest_signal_question: string;
        lowest_signal_bits: number;
        partner_shares_count: number;
        heatmap_interactions_count: number;
        heatmap_claim_lift_pp?: number;
        plain_english_headline: string;
      }
    | undefined;
  if (isRecord(rawOnboarding)) {
    const readNum = (key: string): number => {
      const val = rawOnboarding[key];
      return typeof val === "number" && Number.isFinite(val) ? val : 0;
    };
    const readStr = (key: string): string => {
      const val = rawOnboarding[key];
      return typeof val === "string" ? val.trim() : "";
    };
    const signalReadable = groupN.size > 0 && [...groupN.values()].every((n) => n >= MIN_SAMPLE);
    // The engine names its worst steps whatever their size, so each needs a step of 20+ people behind it.
    const stepReadable = (label: string, matches: (step: Record<string, unknown>) => boolean, size: (step: Record<string, unknown>) => number): boolean =>
      steps.some((step) => isRecord(step) && label.startsWith(`Q${Number(step["step_index"]) + 1} `) && matches(step) && size(step) >= MIN_SAMPLE);
    const answered = (step: Record<string, unknown>) => Number(step["answered"]);
    const dropReadable = stepReadable(
      readStr("biggest_drop_step"),
      (step) => Math.abs(Number(step["dropoff_rate"]) - readNum("biggest_drop_rate")) < 1e-6,
      (step) => answered(step) + Number(step["dropped"])
    );
    const slowReadable = stepReadable(
      readStr("slowest_step"),
      (step) => Math.abs(Number(step["median_latency_ms"]) / 1000 - readNum("slowest_step_seconds")) < 0.051,
      answered
    );
    const tapped = readNum("heatmap_interactions_count");
    const heatmapReadable = tapped >= MIN_SAMPLE && Number(kpis["quiz_completed"]) - tapped >= MIN_SAMPLE;
    onboarding = {
      median_quiz_seconds: readNum("median_quiz_seconds"),
      biggest_macro_leak_label: readStr("biggest_macro_leak_label"),
      biggest_macro_leak_drop_pct: readNum("biggest_macro_leak_drop_pct"),
      biggest_drop_step: dropReadable ? readStr("biggest_drop_step") : "",
      biggest_drop_rate: dropReadable ? readNum("biggest_drop_rate") : 0,
      slowest_step: slowReadable ? readStr("slowest_step") : "",
      slowest_step_seconds: slowReadable ? readNum("slowest_step_seconds") : 0,
      highest_signal_question: signalReadable ? readStr("highest_signal_question") : "",
      highest_signal_bits: signalReadable ? readNum("highest_signal_bits") : 0,
      lowest_signal_question: signalReadable ? readStr("lowest_signal_question") : "",
      lowest_signal_bits: signalReadable ? readNum("lowest_signal_bits") : 0,
      partner_shares_count: Math.max(0, Math.round(readNum("partner_shares_count"))),
      heatmap_interactions_count: Math.max(0, Math.round(tapped)),
      ...(heatmapReadable ? { heatmap_claim_lift_pp: readNum("heatmap_claim_lift_pp") } : {}),
      plain_english_headline: signalReadable ? readStr("plain_english_headline") : "",
    };
  }

  return {
    scope,
    kpis,
    top_signals,
    bandit_lift_cents,
    lift_readable,
    srm,
    sequential_srm_alert,
    top_drop_step,
    zero_cac_share_pct,
    best_ad,
    worst_ad,
    ...(onboarding ? { onboarding } : {}),
  };
}

async function handleApi(
  request: Request,
  env: WorkerEnv,
  url: URL,
  ctx: ExecutionContext | undefined,
  isInviteMode: boolean
): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  // Local previews link back to the local site; everything that can really be mailed links to PUBLIC_ORIGIN.
  const isLocalPreview = (url.hostname === "localhost" || url.hostname === "127.0.0.1") && !isEmailLive(env);
  const publicOrigin = ((!isLocalPreview && env.PUBLIC_ORIGIN) || url.origin).trim().replace(/\/+$/, "");
  const cfConnectingIp = request.headers.get("CF-Connecting-IP")?.trim() || "";
  const clientIp = cfConnectingIp || "local";
  const checkoutMode = effectiveCheckoutMode(env);

  if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
    let dbPromise: Promise<{ ok: number } | null> | null = null;
    try {
      dbPromise = env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    } catch {
      dbPromise = null;
    }
    let wasmOk = false;
    try {
      const constants = callWasm<{ total_steps: number }>("constants");
      wasmOk = typeof constants.total_steps === "number" && constants.total_steps > 0;
    } catch {
      wasmOk = false;
    }
    let dbOk = false;
    if (dbPromise) {
      try {
        const row = await dbPromise;
        dbOk = row?.ok === 1;
      } catch {
        dbOk = false;
      }
    }
    const ok = dbOk && wasmOk && checkoutMode !== "misconfigured";
    const isHead = method === "HEAD";
    return jsonResponse(
      {
        ok,
        service: "orient-sleep-cf-wasm",
        mode: "test",
        checkout: checkoutMode,
        team_protected: Boolean(env.TEAM_KEY?.trim()),
        db_connected: dbOk,
        wasm_ready: wasmOk,
        release: env.RELEASE_ID || "orient-v2-wasm",
      },
      ok ? 200 : 503,
      undefined,
      isHead
    );
  }

  if (path === "/api/config" && (method === "GET" || method === "HEAD")) {
    const tsSiteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
    const turnstileReady = Boolean(env.TURNSTILE_SECRET_KEY?.trim() && tsSiteKey);
    return jsonResponse(
      {
        quiz_version: QUIZ_VERSION,
        list_price_cents: TEST_PRICE_CENTS,
        discount_tiers_cents: [300, 600, 1000],
        email_live: isEmailLive(env),
        ai_live: isAiLive(env),
        checkout_mode: checkoutMode,
        team_key_required: Boolean(env.TEAM_KEY?.trim()),
        turnstile_enabled: turnstileReady,
        turnstile_site_key: turnstileReady ? tsSiteKey : null,
      },
      200,
      undefined,
      method === "HEAD"
    );
  }

  if (path === "/api/quiz/schema" && (method === "GET" || method === "HEAD")) {
    const { json, etag } = getCachedQuizSchema();
    const cacheControl = isInviteMode ? "private, no-store" : "public, max-age=300, stale-while-revalidate=3600";
    if (!isInviteMode && matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": cacheControl,
          "Content-Security-Policy": API_CSP,
          ...SECURITY_HEADERS,
        },
      });
    }
    return rawJsonResponse(json, 200, { ETag: etag, "Cache-Control": cacheControl }, method === "HEAD");
  }

  if (method === "POST" && path !== "/api/webhooks/resend" && path !== "/api/stripe/webhook") {
    verifySameOriginIfPresent(request, url, publicOrigin);
    if (!path.startsWith("/api/team/")) {
      await checkRateLimit(env.REQUESTS, clientIp, "Too many requests. Please wait a moment and try again.");
    }
  }

  if (path === "/api/visit/start" && method === "POST") {
    const ua = (request.headers.get("User-Agent") || "").toLowerCase();
    if (/sqlmap|nikto|masscan|zgrab|scrapy|dirbuster|gobuster/.test(ua)) {
      throw new HttpError(403, "Automated scanner traffic blocked.", "bot_rejected");
    }
    const body = await readJsonObject(request);
    const visitorId = readOptionalNullableString(body, "visitor_id");
    const rawAttr = body["attribution"];
    let attribution: {
      utm_source: string | null;
      utm_medium: string | null;
      utm_campaign: string | null;
      utm_content: string | null;
      ad_id: string | null;
      referrer: string | null;
    } | null = null;
    if (rawAttr !== undefined && rawAttr !== null) {
      if (typeof rawAttr !== "object" || Array.isArray(rawAttr)) {
        throw new HttpError(400, "Field 'attribution' must be an object.", "bad_request");
      }
      const attrObj = rawAttr as Record<string, unknown>;
      attribution = {
        utm_source: readAttributionField(attrObj, "utm_source", 100),
        utm_medium: readAttributionField(attrObj, "utm_medium", 100),
        utm_campaign: readAttributionField(attrObj, "utm_campaign", 160),
        utm_content: readAttributionField(attrObj, "utm_content", 160),
        ad_id: readAttributionField(attrObj, "ad_id", 160),
        referrer: readAttributionField(attrObj, "referrer", 240),
      };
    }
    return jsonResponse(await startVisit(env.DB, { visitor_id: visitorId, attribution }));
  }

  if (path === "/api/landing" && method === "POST") {
    const body = await readJsonObject(request, 1_024);
    const source = readAttributionField(body, "utm_source", 100);
    const isBot = /bot|crawl|spider|slurp|facebookexternalhit/i.test(request.headers.get("User-Agent") || "");
    return jsonResponse({ ok: true, recorded: !isBot && (await recordLandingView(env.DB, source)) });
  }

  if (path === "/api/event" && method === "POST") {
    const body = await readJsonObject(request, 4_096);
    const eventType = readRequiredString(body, "event_type").trim();
    if (!ALLOWED_ONBOARDING_EVENTS.has(eventType)) {
      throw new HttpError(400, "Unsupported onboarding event_type.", "bad_request");
    }
    const rawVisitorId = readOptionalNullableString(body, "visitor_id");
    const rawAttemptId = readOptionalNullableString(body, "attempt_id");
    const visitorId = rawVisitorId && rawVisitorId.trim() ? rawVisitorId.trim() : null;
    const attemptId = rawAttemptId && rawAttemptId.trim() ? rawAttemptId.trim() : null;
    if (visitorId && visitorId.length > 128) {
      throw new HttpError(400, "Field 'visitor_id' is too long.", "bad_request");
    }
    if (attemptId && attemptId.length > 128) {
      throw new HttpError(400, "Field 'attempt_id' is too long.", "bad_request");
    }
    const rawMeta = body["meta"];
    let meta: Record<string, string | number | boolean> | null = null;
    if (rawMeta !== undefined && rawMeta !== null) {
      if (!isRecord(rawMeta)) {
        throw new HttpError(400, "Field 'meta' must be an object.", "bad_request");
      }
      const entries = Object.entries(rawMeta);
      if (entries.length > 8) {
        throw new HttpError(400, "Field 'meta' may contain at most 8 keys.", "bad_request");
      }
      const sanitized: Record<string, string | number | boolean> = {};
      for (const [k, v] of entries) {
        if (!k || k.length > 48 || k === "__proto__" || k === "constructor" || k === "prototype" || containsEmailMarker(k)) {
          throw new HttpError(400, "Invalid key in field 'meta'.", "bad_request");
        }
        if (typeof v === "string") {
          if (v.length > 120) {
            throw new HttpError(400, "Field 'meta' string values must be at most 120 characters.", "bad_request");
          }
          sanitized[k] = containsEmailMarker(v) ? "redacted" : v;
        } else if (typeof v === "number") {
          if (!Number.isFinite(v)) {
            throw new HttpError(400, "Field 'meta' numeric values must be finite.", "bad_request");
          }
          sanitized[k] = v;
        } else if (typeof v === "boolean") {
          sanitized[k] = v;
        } else {
          throw new HttpError(400, "Field 'meta' values must be string, number, or boolean.", "bad_request");
        }
      }
      meta = entries.length > 0 ? sanitized : null;
    }
    return jsonResponse(
      await recordOnboardingEvent(env.DB, {
        visitorId,
        attemptId,
        eventType,
        meta,
      })
    );
  }

  if (path === "/api/quiz/answer" && method === "POST") {
    const body = await readJsonObject(request);
    const attemptId = readRequiredString(body, "attempt_id");
    const stepIndex = readRequiredNonNegativeInt(body, "step_index");
    const answerIndex = readRequiredNonNegativeInt(body, "answer_index");
    const latencyMs = readOptionalNumber(body, "latency_ms");
    return jsonResponse(
      await recordAnswer(env.DB, {
        attempt_id: attemptId,
        step_index: stepIndex,
        answer_index: answerIndex,
        latency_ms: latencyMs,
      })
    );
  }

  if (path === "/api/quiz/result" && method === "POST") {
    await checkRateLimit(env.CLAIMS, `llm:${clientIp}`, "Please wait a moment before generating another Sleep Brief.");
    const body = await readJsonObject(request);
    const attemptId = readRequiredString(body, "attempt_id");
    return jsonResponse(await generateOrGetResult(env.DB, env, attemptId));
  }

  if (path === "/api/offer/claim" && method === "POST") {
    await checkRateLimit(env.CLAIMS, clientIp, "Please wait a minute before requesting another email.");
    const body = await readJsonObject(request);
    const website = readOptionalString(body, "website");
    if (website.trim().length > 0) {
      throw new HttpError(400, "Submission rejected.", "bot_rejected");
    }
    const attemptId = readRequiredString(body, "attempt_id");
    const email = readRequiredString(body, "email");
    const reminderOptIn = readOptionalBoolean(body, "reminder_opt_in");
    const cfTurnstileResp = readOptionalString(body, "cf-turnstile-response");
    const turnstileTokenField = readOptionalString(body, "turnstile_token");

    const tsSecret = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
    const tsSiteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
    const turnstileReady = Boolean(tsSecret && tsSiteKey);
    if (Boolean(tsSecret) !== Boolean(tsSiteKey)) {
      console.warn(
        JSON.stringify({
          event: "turnstile_partial_config",
          has_secret_key: Boolean(tsSecret),
          has_site_key: Boolean(tsSiteKey),
        })
      );
    }
    if (turnstileReady) {
      const token = cfTurnstileResp.trim() || turnstileTokenField.trim();
      if (!token || token.length > 2048) {
        throw new HttpError(403, "Bot verification required.", "turnstile_required");
      }
      const allowedHosts = new Set<string>(["orientsleep.com", "www.orientsleep.com"]);
      let publicOriginHost = "";
      try {
        publicOriginHost = new URL(publicOrigin).hostname.toLowerCase();
      } catch {
        publicOriginHost = "";
      }
      const reqHost = url.hostname.toLowerCase();
      const isProdOrigin =
        publicOriginHost === "orientsleep.com" || publicOriginHost === "www.orientsleep.com";
      const isLocalDev = (reqHost === "localhost" || reqHost === "127.0.0.1") && !cfConnectingIp;
      if (!isProdOrigin) {
        if (publicOriginHost) allowedHosts.add(publicOriginHost);
        if (reqHost) allowedHosts.add(reqHost);
      } else if (isLocalDev) {
        allowedHosts.add(reqHost);
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      try {
        const verifyBody = new URLSearchParams({ secret: tsSecret, response: token });
        if (cfConnectingIp) {
          verifyBody.set("remoteip", cfConnectingIp);
        }
        const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: verifyBody,
          signal: ctrl.signal,
        });
        if (!verifyRes.ok) {
          throw new HttpError(403, "Bot verification unavailable. Please retry.", "turnstile_failed");
        }
        const verifyJson = (await verifyRes.json().catch(() => ({}))) as {
          success?: unknown;
          action?: unknown;
          hostname?: unknown;
        };
        const returnedHost = typeof verifyJson.hostname === "string" ? verifyJson.hostname.toLowerCase() : "";
        if (
          verifyJson.success !== true ||
          verifyJson.action !== "offer_claim" ||
          !returnedHost ||
          !allowedHosts.has(returnedHost)
        ) {
          throw new HttpError(403, "Bot verification failed. Please retry.", "turnstile_failed");
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(403, "Bot verification failed. Please retry.", "turnstile_failed");
      } finally {
        clearTimeout(timer);
      }
    }
    return jsonResponse(
      await claimOffer(env.DB, env, publicOrigin, {
        attempt_id: attemptId,
        email,
        reminder_opt_in: reminderOptIn,
      })
    );
  }

  if (path === "/api/checkout/apply" && method === "POST") {
    const body = await readJsonObject(request);
    const attemptId = readOptionalString(body, "attempt_id");
    const code = readOptionalString(body, "code");
    return jsonResponse(await applyCode(env.DB, attemptId, code, readOptionalBoolean(body, "resume")));
  }

  if (path === "/api/checkout/complete" && method === "POST") {
    assertCheckoutConfigured(checkoutMode);
    if (checkoutMode === "stripe-test") {
      throw new HttpError(400, "Stripe Test Checkout is active; use /api/checkout/stripe-session.", "stripe_test_required");
    }
    const body = await readJsonObject(request);
    const attemptId = readOptionalNullableString(body, "attempt_id");
    const code = readRequiredString(body, "code");
    const testCardLast4 = readOptionalNullableString(body, "test_card_last4");
    const cardNumber = readOptionalNullableString(body, "card_number");
    return jsonResponse(
      await completeCheckout(env.DB, {
        attempt_id: attemptId,
        code,
        test_card_last4: testCardLast4,
        card_number: cardNumber ?? undefined,
      })
    );
  }

  if (path === "/api/checkout/stripe-session" && method === "POST") {
    await checkRateLimit(
      env.CLAIMS,
      `stripe_session:${clientIp}`,
      "Too many checkout session requests. Please wait a minute."
    );
    assertCheckoutConfigured(checkoutMode);
    if (checkoutMode !== "stripe-test") {
      throw new HttpError(400, "Stripe Test Checkout is not enabled in this environment.", "bad_request");
    }
    const body = await readJsonObject(request);
    const attemptId = readOptionalNullableString(body, "attempt_id");
    const code = readRequiredString(body, "code");
    const offer = await prepareStripeCheckoutOffer(env.DB, code, attemptId);
    const session = await createStripeTestCheckoutSession(env.STRIPE_TEST_SECRET_KEY ?? "", {
      publicOrigin,
      offerId: offer.id,
      attemptId: offer.attempt_id,
      code: offer.code,
      email: offer.email_normalized,
      netCents: offer.net_cents,
      discountCents: offer.discount_cents,
    });
    return jsonResponse({
      ok: true,
      mode: "stripe-test",
      session_id: session.id,
      url: session.url,
      offer_id: offer.id,
      code: offer.code,
      net_cents: offer.net_cents,
    });
  }

  if (path === "/api/checkout/stripe-status" && method === "GET") {
    await checkRateLimit(env.REQUESTS, `stripe_status:${clientIp}`, "Too many checkout status checks. Please wait a moment.");
    const sessionId = (url.searchParams.get("session_id") || "").trim();
    if (!/^cs_test_[A-Za-z0-9_]{8,128}$/.test(sessionId)) {
      throw new HttpError(400, "Valid Stripe test session_id (cs_test_...) is required.", "bad_request");
    }
    const existing = await getOrderReceiptByStripeSession(env.DB, sessionId);
    if (existing) return jsonResponse({ ok: true, status: "paid", receipt: existing });
    if (checkoutMode !== "stripe-test") throw new HttpError(404, "Order receipt not found.", "not_found");

    await checkRateLimit(env.CLAIMS, `stripe_lookup:${clientIp}`, "Too many Stripe session lookups. Please wait a minute.");
    const session = await fetchStripeTestCheckoutSession(env.STRIPE_TEST_SECRET_KEY ?? "", sessionId);
    if (session.payment_status !== "paid") {
      return jsonResponse({ ok: false, status: session.payment_status, session_status: session.status, receipt: null }, 202);
    }
    const offerId = session.metadata.offer_id || session.client_reference_id || "";
    if (!offerId) throw new HttpError(400, "Stripe test session missing offer metadata.", "bad_request");
    const receipt = await recordStripeTestOrder(env.DB, {
      offerId,
      attemptId: session.metadata.attempt_id || null,
      stripeSessionId: session.id,
      amountTotalCents: session.amount_total,
      currency: session.currency,
    });
    return jsonResponse({ ok: true, status: "paid", receipt });
  }

  if (path === "/api/stripe/webhook") {
    if (method !== "POST") {
      return jsonResponse({ error: "Method not allowed. Use POST.", code: "method_not_allowed" }, 405, { Allow: "POST" });
    }
    const rawBody = await readTextLimited(request, 262_144);
    const secret = env.STRIPE_TEST_WEBHOOK_SECRET?.trim();
    if (!secret) {
      await bumpStripeWebhookHealth(env.DB, "missing_secret");
      throw new HttpError(401, "STRIPE_TEST_WEBHOOK_SECRET must be configured.", "unauthorized");
    }
    if (!(await verifyStripeWebhookSignature(secret, request.headers.get("stripe-signature") || "", rawBody))) {
      await bumpStripeWebhookHealth(env.DB, "invalid_signature");
      throw new HttpError(401, "Invalid or expired Stripe webhook signature.", "unauthorized");
    }
    let rawEvt: unknown;
    try {
      rawEvt = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Invalid Stripe webhook JSON.", "bad_request");
    }
    if (typeof rawEvt !== "object" || rawEvt === null || Array.isArray(rawEvt)) {
      throw new HttpError(400, "Stripe webhook JSON must be an object.", "bad_request");
    }
    const evt = rawEvt as {
      type?: unknown;
      livemode?: unknown;
      data?: {
        object?: {
          id?: unknown;
          payment_status?: unknown;
          livemode?: unknown;
          amount_total?: unknown;
          currency?: unknown;
          client_reference_id?: unknown;
          metadata?: Record<string, unknown>;
        };
      };
    };
    const obj =
      typeof evt.data === "object" && evt.data !== null && typeof evt.data.object === "object" && evt.data.object !== null
        ? evt.data.object
        : undefined;
    if (evt.livemode !== false || (obj && obj.livemode !== false)) {
      await bumpStripeWebhookHealth(env.DB, "rejected_livemode");
      throw new HttpError(403, "Live-mode Stripe events are forbidden on this test-only funnel.", "forbidden");
    }
    if (evt.type === "checkout.session.completed" && obj) {
      const metadata =
        typeof obj.metadata === "object" && obj.metadata !== null && !Array.isArray(obj.metadata)
          ? obj.metadata
          : undefined;
      const rawMetaOfferId = metadata?.["offer_id"];
      const metaOfferId = typeof rawMetaOfferId === "string" ? rawMetaOfferId : "";
      const clientRefId = typeof obj.client_reference_id === "string" ? obj.client_reference_id : "";
      const offerId = metaOfferId || clientRefId;
      const objId = typeof obj.id === "string" ? obj.id : "";
      if (objId.startsWith("cs_test_") && obj.payment_status === "paid" && offerId) {
        const rawAttemptId = metadata?.["attempt_id"];
        let res: { order_id: string; created: boolean };
        try {
          res = await recordStripeTestOrder(env.DB, {
            offerId,
            attemptId: typeof rawAttemptId === "string" ? rawAttemptId : null,
            stripeSessionId: objId,
            amountTotalCents: typeof obj.amount_total === "number" ? obj.amount_total : null,
            currency: typeof obj.currency === "string" ? obj.currency : null,
          });
        } catch (err) {
          if (err instanceof HttpError) {
            try {
              await bumpStripeWebhookHealth(env.DB, err.code || "fulfill_error");
            } catch {
              // Never mask the primary fulfillment error.
            }
          }
          throw err;
        }
        await bumpStripeWebhookHealth(env.DB, res.created ? "fulfilled_v2" : "duplicate_ignored");
        return jsonResponse({ ok: true, received: true, order_id: res.order_id, created: res.created });
      }
    }
    await bumpStripeWebhookHealth(env.DB, "ignored_event");
    return jsonResponse({ ok: true, received: true });
  }

  if (path.startsWith("/api/unsubscribe/") && (method === "GET" || method === "POST")) {
    if (method === "GET") {
      await checkRateLimit(env.REQUESTS, `unsub:${clientIp}`, "Too many requests. Please wait a moment and try again.");
    }
    const token = decodeUriParam(path.slice("/api/unsubscribe/".length));
    if (!token.trim()) {
      throw new HttpError(404, "Invalid unsubscribe link.", "not_found");
    }
    if (method === "GET" && (request.headers.get("Accept") || "").includes("text/html")) {
      return new Response(null, {
        status: 302,
        headers: { ...SECURITY_HEADERS, "Content-Security-Policy": API_CSP, "Cache-Control": "private, no-store", Location: `/unsubscribe/${encodeURIComponent(token)}` },
      });
    }
    return jsonResponse(await unsubscribeByToken(env.DB, token, method === "POST" ? "apply" : "check"));
  }

  if (path === "/api/webhooks/resend" && method === "POST") {
    const rawBody = await readTextLimited(request, 262_144);
    const secret = env.RESEND_WEBHOOK_SECRET?.trim();
    if (!secret) {
      throw new HttpError(401, "RESEND_WEBHOOK_SECRET must be configured.", "unauthorized");
    }
    const valid = await verifySvixSignature(
      secret,
      request.headers.get("svix-id") || "",
      request.headers.get("svix-timestamp") || "",
      request.headers.get("svix-signature") || "",
      rawBody
    );
    if (!valid) throw new HttpError(401, "Invalid or expired Resend webhook signature.", "unauthorized");

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Invalid webhook JSON.", "bad_request");
    }
    if (typeof rawParsed !== "object" || rawParsed === null || Array.isArray(rawParsed)) {
      throw new HttpError(400, "Webhook JSON must be an object.", "bad_request");
    }
    const parsed = rawParsed as { type?: unknown; data?: unknown };
    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    const data =
      typeof parsed.data === "object" && parsed.data !== null && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : null;
    const rawEmailId = data?.["email_id"];
    const rawDataId = data?.["id"];
    const providerMessageId =
      typeof rawEmailId === "string"
        ? rawEmailId
        : typeof rawDataId === "string"
          ? rawDataId
          : "";
    return jsonResponse(await handleResendWebhook(env.DB, eventType, providerMessageId, request.headers.get("svix-id") || ""));
  }

  if (path === "/api/team/report" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = readTeamScope(url.searchParams.get("scope"));
    if (scope === "real") return rawJsonResponse((await buildRealReportEntry(env.DB)).bodyJson);
    return rawJsonResponse((await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB))).bodyJson);
  }

  if (path === "/api/team/intelligence" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = readTeamScope(url.searchParams.get("scope"));
    const cachedSynthetic =
      scope === "synthetic"
        ? (await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB))).report
        : undefined;
    return jsonResponse(await buildTeamIntelligence(env.DB, scope, cachedSynthetic));
  }

  if (path === "/api/team/visitors" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    const scope = readTeamScope(readOptionalString(body, "scope"));
    const q = readOptionalString(body, "q");
    if (scope === "real") return jsonResponse(await searchRealVisitors(env.DB, q));
    const extraBatches = await getSyntheticExtraBatches(env.DB);
    return rawJsonResponse(getCachedSyntheticVisitorsJson(extraBatches, q));
  }

  if (path === "/api/team/visitor" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    const email = readRequiredString(body, "email");
    // The one team route that needs a scope: a person lookup must never guess which data to search.
    const scope = readTeamScope(readRequiredString(body, "scope"));
    if (scope === "synthetic") {
      const extraBatches = await getSyntheticExtraBatches(env.DB);
      return rawJsonResponse(getCachedSyntheticXRayJson(extraBatches, email));
    }
    return jsonResponse(await realVisitorXRay(env.DB, email));
  }

  if (path === "/api/team/simulate-step" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    await readJsonObject(request);
    return rawJsonResponse((await getCachedSyntheticReportEntry(env, ctx, await incrementSyntheticExtraBatches(env.DB))).bodyJson);
  }

  if (path === "/api/team/refit" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    requireLiveAction(url, body);
    return jsonResponse(await refitAndPersistRealPolicy(env.DB, true));
  }

  if (path === "/api/team/ai-memo" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    const scope = readTeamScope(readOptionalString(body, "scope"));
    const report: Record<string, unknown> =
      scope === "real"
        ? await buildRealReport(env.DB)
        : (await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB))).report;
    const summary = buildTeamMemoSummary(scope, report);
    const memo = await writeTeamExecutiveMemo(env, summary);
    return jsonResponse({ ok: true, scope, ...memo });
  }

  if (path === "/api/team/verdict" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    const scope = readTeamScope(readOptionalString(body, "scope"));
    const report =
      scope === "real"
        ? await buildRealReport(env.DB)
        : (await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB))).report;
    return getCachedTeamVerdictResponse(env, ctx, scope, report);
  }

  if (path === "/api/team/trigger-reminder" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject(request);
    requireLiveAction(url, body);
    // One named person per request. Only the scheduled job reminds everyone who is due.
    const email = readRequiredString(body, "email").trim();
    return jsonResponse(await sendDueReminders(env.DB, env, publicOrigin, email));
  }

  if (path === "/api/team/export" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = readTeamScope(url.searchParams.get("scope"));
    const dataset = url.searchParams.get("dataset") === "visitors" ? "visitors" : "intent";
    const format = url.searchParams.get("format") === "json" ? "json" : "csv";

    if (dataset === "visitors") {
      const extraBatches = scope === "synthetic" ? await getSyntheticExtraBatches(env.DB) : 0;
      const bucketMs = currentSyntheticBucketMs();
      const res =
        scope === "real"
          ? await exportRealVisitors(env.DB)
          : callWasm<{ total: number; matches: Array<Record<string, unknown>> }>("synthetic_visitors", {
              now_ms: bucketMs,
              extra_batches: extraBatches,
              query: "",
              all: true,
            });
      if (format === "json") return jsonResponse(res);
      const rows = res.matches.map((m: Record<string, unknown>) => ({
        ...m,
        discount_usd: (Number(m["discount_cents"]) / 100).toFixed(2),
        discount_group: m["arm"] === "random_holdout" ? "Random discount" : "Smart pricing",
        offered_at: new Date(Number(m["offered_at"])).toISOString(),
      }));
      const csv = toCsv(rows, ["is_synthetic", "email", "offer_code", "discount_usd", "discount_group", "purchased", "unsubscribed", "source", "campaign", "ad_id", "offered_at"]);
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="orient-${scope === "real" ? "live-test-mode" : "simulated"}-visitors.csv"`,
          "X-Total-Count": String(res.total),
          "Cache-Control": "private, no-store",
          "Content-Security-Policy": API_CSP,
          ...SECURITY_HEADERS,
        },
      });
    }

    const rep =
      scope === "real"
        ? await buildRealReport(env.DB)
        : (await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB))).report;
    const rows = rep.intent_leaderboard.map((r) => ({
      ...r,
      is_synthetic: scope === "synthetic",
    }));
    if (format === "json") return jsonResponse({ scope, intent_leaderboard: rows });
    const csv = toCsv(rows, [
      "is_synthetic",
      "question_key",
      "branch_key",
      "short_tag",
      "naive_rate",
      "deconfounded_rate",
      "lift_pp",
      "ci_low_pp",
      "ci_high_pp",
      "fdr_q_value",
      "fdr_significant",
      "sample_n",
      "mature_random_n",
      "naive_misleading",
    ]);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="orient-${scope === "real" ? "live-test-mode" : "simulated"}-intent.csv"`,
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": API_CSP,
        ...SECURITY_HEADERS,
      },
    });
  }

  return jsonResponse({ error: "API route not found.", code: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = url.protocol === "https:";
    const isHead = request.method === "HEAD";
    let response: Response;
    try {
      if (url.pathname === "/health" && (request.method === "GET" || isHead)) {
        const checkout = effectiveCheckoutMode(env);
        response = jsonResponse(
          {
            ok: checkout !== "misconfigured",
            mode: "test",
            checkout,
            team_protected: Boolean(env.TEAM_KEY?.trim()),
            service: "orient-sleep-cf-wasm",
            release: env.RELEASE_ID || "orient-v2-wasm",
          },
          200,
          undefined,
          isHead
        );
        return withTransportSecurity(response, isHttps, isHead);
      }

      const webhookOrPublic =
        url.pathname === "/api/health" ||
        url.pathname === "/api/stripe/webhook" ||
        url.pathname === "/api/webhooks/resend" ||
        url.pathname.startsWith("/api/unsubscribe/") ||
        url.pathname.startsWith("/unsubscribe/");

      const isInviteMode = String(env.SITE_ACCESS ?? "").trim().toLowerCase() === "invite";
      const rawInviteToken = env.INVITE?.trim() ?? "";
      const inviteToken = rawInviteToken && !/[\r\n;\s]/.test(rawInviteToken) ? rawInviteToken : "";

      if (isInviteMode && !webhookOrPublic) {
        if (!inviteToken) {
          if (url.pathname.startsWith("/api/")) {
            response = jsonResponse({ error: "Site invite access is not configured.", code: "invite_unconfigured" }, 503);
          } else {
            response = new Response("Site invite access is not configured.", {
              status: 503,
              headers: {
                ...SECURITY_HEADERS,
                "Content-Security-Policy": API_CSP,
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "private, no-store",
              },
            });
          }
          return withTransportSecurity(response, isHttps, isHead);
        }

        if (url.pathname.startsWith("/visit/") && (request.method === "GET" || isHead)) {
          if (isHead) {
            response = new Response(null, {
              status: 405,
              headers: {
                ...SECURITY_HEADERS,
                "Content-Security-Policy": API_CSP,
                "Allow": "GET",
                "Cache-Control": "private, no-store",
              },
            });
            return withTransportSecurity(response, isHttps, isHead);
          }
          const clientIp = request.headers.get("CF-Connecting-IP")?.trim() || "local";
          await checkRateLimit(env.CLAIMS, `visit:${clientIp}`, "Too many invite attempts. Please wait a minute.");
          const candidate = url.pathname.slice("/visit/".length);
          if (await timingSafeEqualStr(candidate, inviteToken)) {
            const dest = url.searchParams.get("view") === "team" ? "/team" : "/";
            url.searchParams.delete("view");
            response = new Response(null, {
              status: 303,
              headers: {
                ...SECURITY_HEADERS,
                "Content-Security-Policy": API_CSP,
                "Cache-Control": "private, no-store",
                Location: `${dest}${url.search}`,
                "Set-Cookie": `__Host-orient=${inviteToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`,
              },
            });
          } else {
            response = new Response("Private Orient Sleep preview. Open your invitation link to continue.", {
              status: 403,
              headers: {
                ...SECURITY_HEADERS,
                "Content-Security-Policy": API_CSP,
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "private, no-store",
              },
            });
          }
          return withTransportSecurity(response, isHttps, isHead);
        }

        const cookieVal = parseCookie(request.headers.get("Cookie"), "__Host-orient") || "";
        if (!(await timingSafeEqualStr(cookieVal, inviteToken))) {
          if (url.pathname.startsWith("/api/")) {
            response = jsonResponse(
              { error: "Private Orient Sleep preview. Open your invitation link to continue.", code: "invite_required" },
              403
            );
          } else {
            response = new Response("Private Orient Sleep preview. Open your invitation link to continue.", {
              status: 403,
              headers: {
                ...SECURITY_HEADERS,
                "Content-Security-Policy": API_CSP,
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "private, no-store",
              },
            });
          }
          return withTransportSecurity(response, isHttps, isHead);
        }
      }

      if (url.pathname.startsWith("/api/")) {
        response = await handleApi(request, env, url, ctx, isInviteMode);
      } else {
        const isGetOrHead = request.method === "GET" || isHead;
        const hasFileExt = /\/[^/]+\.[a-zA-Z0-9]{1,8}$/.test(url.pathname);
        const isSpaRoute = isGetOrHead && !url.pathname.startsWith("/assets/") && !hasFileExt;
        if (isSpaRoute) {
          if (!cachedSpaShell) {
            const shellRes = await env.ASSETS.fetch(new Request(new URL("/", url)));
            if (shellRes.ok) {
              const html = await shellRes.text();
              const contentType = shellRes.headers.get("Content-Type") || "text/html; charset=utf-8";
              const etag = shellRes.headers.get("ETag") || `W/"spa-${fnv1aHex(html)}-${html.length}"`;
              cachedSpaShell = {
                html,
                etag,
                contentType,
                linkHeader: extractEarlyHintLinks(html),
              };
            }
          }
          if (cachedSpaShell) {
            const cacheControl = isInviteMode ? "private, no-store" : "public, max-age=0, must-revalidate";
            const headers: Record<string, string> = {
              "Content-Type": cachedSpaShell.contentType,
              "Cache-Control": cacheControl,
              ETag: cachedSpaShell.etag,
              "Content-Security-Policy": SPA_CSP,
              ...SECURITY_HEADERS,
            };
            if (cachedSpaShell.linkHeader) headers["Link"] = cachedSpaShell.linkHeader;
            if (!isInviteMode && matchesIfNoneMatch(request.headers.get("If-None-Match"), cachedSpaShell.etag)) {
              response = new Response(null, { status: 304, headers });
            } else {
              response = new Response(isHead ? null : cachedSpaShell.html, { status: 200, headers });
            }
            return withTransportSecurity(response, isHttps, isHead);
          }
        }
        let assetRes = await env.ASSETS.fetch(request);
        // Only page routes can fall back to HTML. Missing chunks and static files must stay 404s.
        if (assetRes.status === 404 && !url.pathname.startsWith("/assets/") && !hasFileExt && isGetOrHead) {
          assetRes = await env.ASSETS.fetch(new Request(new URL("/", url), request));
        }
        const assetContentType = (assetRes.headers.get("Content-Type") || "").toLowerCase();
        const assetCsp = assetContentType.includes("text/html") || !assetContentType ? SPA_CSP : API_CSP;
        response = withSecurityHeaders(assetRes, assetCsp);
      }
    } catch (err) {
      if (err instanceof HttpError || err instanceof UpstreamHttpError) {
        response = jsonResponse({ error: err.message, code: err.code }, err.status);
      } else if (err instanceof WasmDispatchError) {
        response = jsonResponse({ error: err.message, code: "wasm_error" }, err.status);
      } else {
        console.error(JSON.stringify({ event: "unhandled_worker_error", http_status: 500 }));
        response = jsonResponse({ error: "Internal server error.", code: "internal_error" }, 500);
      }
    }
    return withTransportSecurity(response, isHttps, isHead);
  },

  async email(message: ForwardableEmailMessage, env: WorkerEnv): Promise<void> {
    const target = (message.to || "").trim().toLowerCase();
    const expected = (env.MAIL_FROM || "noreply@orientsleep.com").trim().toLowerCase();
    console.log(JSON.stringify({ event: "inbound_email_rejected", to: target, expected }));
    message.setReject("This address does not accept replies.");
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const publicOrigin = (env.PUBLIC_ORIGIN || "https://orientsleep.com").trim();
    ctx.waitUntil(
      (async () => {
        let remindersChecked: number | null = null;
        let remindersSent: number | null = null;
        let policyVersion: string | null = null;
        let snapshotSaved: boolean | null = null;
        try {
          const rem = await sendDueReminders(env.DB, env, publicOrigin, null);
          remindersChecked = rem.checked_eligible;
          remindersSent = rem.sent;
        } catch (err) {
          console.error(
            JSON.stringify({
              event: "scheduled_reminders_failed",
              error_type: err instanceof Error ? err.name : typeof err,
            })
          );
        }
        try {
          const pol = await refitAndPersistRealPolicy(env.DB, false);
          policyVersion = pol.policy_version;
          snapshotSaved = pol.snapshot_saved;
        } catch (err) {
          console.error(
            JSON.stringify({
              event: "scheduled_refit_failed",
              error_type: err instanceof Error ? err.name : typeof err,
            })
          );
        }
        if (isAiLive(env)) {
          try {
            const syn = await getCachedSyntheticReportEntry(env, ctx, await getSyntheticExtraBatches(env.DB));
            await getCachedTeamVerdictResponse(env, ctx, "synthetic", syn.report);
            const real = await buildRealReport(env.DB);
            await getCachedTeamVerdictResponse(env, ctx, "real", real);
          } catch {
            // Warm-up failures are non-fatal; live requests recompute cleanly.
          }
        }
        console.log(
          JSON.stringify({
            event: "scheduled_maintenance_complete",
            reminders_checked: remindersChecked,
            reminders_sent: remindersSent,
            policy_version: policyVersion,
            snapshot_saved: snapshotSaved,
          })
        );
      })()
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
