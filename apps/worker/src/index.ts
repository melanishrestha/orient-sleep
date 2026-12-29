import {
  timingSafeEqualStr,
  verifyStripeWebhookSignature,
  verifySvixSignature,
} from "./crypto";
import {
  applyCode,
  buildRealReport,
  bumpStripeWebhookHealth,
  claimOffer,
  completeCheckout,
  generateOrGetResult,
  getLiveTelemetry,
  getOrderReceiptByStripeSession,
  getSyntheticExtraBatches,
  handleResendWebhook,
  HttpError,
  incrementSyntheticExtraBatches,
  prepareStripeCheckoutOffer,
  QUIZ_VERSION,
  realVisitorXRay,
  recordAnswer,
  recordStripeTestOrder,
  refitAndPersistRealPolicy,
  searchRealVisitors,
  sendDueReminders,
  startVisit,
  TEST_PRICE_CENTS,
  unsubscribeByToken,
} from "./db";
import {
  createStripeTestCheckoutSession,
  fetchStripeTestCheckoutSession,
  isAiLive,
  isEmailLive,
  UpstreamHttpError,
} from "./integrations";
import { callWasm, WasmDispatchError } from "./wasm";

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
type CheckoutMode = "stripe-test" | "test_builtin";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

// Bounded 2-entry isolate cache for deterministic synthetic WASM reports (5-min bucket, zero PII).
const SYNTHETIC_CACHE = new Map<string, Record<string, unknown>>();
const SYNTHETIC_BUCKET_MS = 5 * 60_000;

function getCachedSyntheticReport(extraBatches: number): Record<string, unknown> {
  const bucketMs = Math.floor(Date.now() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
  const key = `${bucketMs}:${extraBatches}`;
  const hit = SYNTHETIC_CACHE.get(key);
  if (hit) return hit;
  const fresh = callWasm<Record<string, unknown>>("synthetic_report", {
    now_ms: bucketMs,
    extra_batches: extraBatches,
  });
  if (SYNTHETIC_CACHE.size >= 2) {
    const oldest = SYNTHETIC_CACHE.keys().next().value;
    if (oldest !== undefined) SYNTHETIC_CACHE.delete(oldest);
  }
  SYNTHETIC_CACHE.set(key, fresh);
  return fresh;
}

function effectiveCheckoutMode(env: WorkerEnv): CheckoutMode {
  const configured = String(env.CHECKOUT_MODE || "stripe-test").trim().toLowerCase();
  if (configured === "stripe-test") return "stripe-test";
  return "test_builtin";
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function decodeUriParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Malformed URL parameter encoding.", "bad_request");
  }
}

async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
  const contentLen = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new HttpError(413, "Request payload too large.", "payload_too_large");
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new HttpError(413, "Request payload too large.", "payload_too_large");
  }
  return text;
}

async function readJsonObject<T extends Record<string, unknown>>(request: Request, maxBytes = 65_536): Promise<T> {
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

async function checkRateLimit(limiter: RateLimit | undefined, key: string, message: string): Promise<void> {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, message, "rate_limited");
}

async function verifyTeamAccess(request: Request, env: WorkerEnv, clientIp: string): Promise<void> {
  await checkRateLimit(env.REQUESTS, `team:${clientIp}`, "Too many team requests. Please wait a moment.");
  const expected = env.TEAM_KEY?.trim() ?? "";
  if (!expected) {
    const origin = (env.PUBLIC_ORIGIN || "").trim().toLowerCase();
    if (origin.startsWith("https://") && !origin.includes("localhost") && !origin.includes("127.0.0.1")) {
      throw new HttpError(503, "TEAM_KEY is not configured in production.", "team_key_unconfigured");
    }
    return;
  }
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const supplied = bearer || (request.headers.get("X-Team-Key") || "").trim();
  if (!(await timingSafeEqualStr(supplied, expected))) {
    throw new HttpError(401, "Valid TEAM_KEY Bearer token required.", "unauthorized");
  }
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
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function toCsv(rows: Array<Record<string, unknown>>, cols: string[]): string {
  const lines = [cols.join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => csvEscape(row[c])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

async function handleApi(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const publicOrigin = (env.PUBLIC_ORIGIN || url.origin).trim().replace(/\/+$/, "");
  const clientIp = request.headers.get("CF-Connecting-IP") || "local";
  const checkoutMode = effectiveCheckoutMode(env);

  if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
    let dbOk = false;
    try {
      const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
      dbOk = row?.ok === 1;
    } catch {
      dbOk = false;
    }
    let wasmOk = false;
    try {
      wasmOk = callWasm<{ total_steps: number }>("constants").total_steps === 7;
    } catch {
      wasmOk = false;
    }
    const ok = dbOk && wasmOk;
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
      ok ? 200 : 503
    );
  }

  if (path === "/api/config" && method === "GET") {
    const turnstileReady = Boolean(env.TURNSTILE_SECRET_KEY?.trim() && env.TURNSTILE_SITE_KEY?.trim());
    return jsonResponse({
      quiz_version: QUIZ_VERSION,
      list_price_cents: TEST_PRICE_CENTS,
      discount_tiers_cents: [300, 600, 1000],
      email_live: isEmailLive(env),
      ai_live: isAiLive(env),
      checkout_mode: checkoutMode,
      team_key_required: Boolean(env.TEAM_KEY?.trim()),
      turnstile_enabled: turnstileReady,
      turnstile_site_key: turnstileReady ? env.TURNSTILE_SITE_KEY!.trim() : null,
    });
  }

  if (path === "/api/quiz/schema" && method === "GET") {
    return jsonResponse(callWasm("quiz_schema"));
  }

  if (method === "POST" && path !== "/api/webhooks/resend" && path !== "/api/stripe/webhook") {
    await checkRateLimit(env.REQUESTS, clientIp, "Too many requests. Please wait a moment and try again.");
  }

  if (path === "/api/visit/start" && method === "POST") {
    const ua = (request.headers.get("User-Agent") || "").toLowerCase();
    if (/sqlmap|nikto|masscan|zgrab|scrapy|dirbuster|gobuster/.test(ua)) {
      throw new HttpError(403, "Automated scanner traffic blocked.", "bot_rejected");
    }
    const body = await readJsonObject<{ visitor_id?: string | null; attribution?: Record<string, string | null> | null }>(request);
    return jsonResponse(await startVisit(env.DB, body));
  }

  if (path === "/api/quiz/answer" && method === "POST") {
    const body = await readJsonObject<{ attempt_id: string; step_index: number; answer_index: number; latency_ms?: number | null }>(request);
    return jsonResponse(await recordAnswer(env.DB, body));
  }

  if (path === "/api/quiz/result" && method === "POST") {
    await checkRateLimit(env.CLAIMS, `llm:${clientIp}`, "Please wait a moment before generating another Sleep Brief.");
    const body = await readJsonObject<{ attempt_id: string }>(request);
    return jsonResponse(await generateOrGetResult(env.DB, env, body.attempt_id || ""));
  }

  if (path === "/api/offer/claim" && method === "POST") {
    await checkRateLimit(env.CLAIMS, clientIp, "Please wait a minute before requesting another email.");
    const body = await readJsonObject<{
      attempt_id: string;
      email: string;
      reminder_opt_in?: boolean;
      website?: string;
      turnstile_token?: string;
      "cf-turnstile-response"?: string;
    }>(request);
    if (typeof body.website === "string" && body.website.trim().length > 0) {
      throw new HttpError(400, "Submission rejected.", "bot_rejected");
    }
    const tsSecret = env.TURNSTILE_SECRET_KEY?.trim();
    if (tsSecret) {
      const rawToken =
        typeof body["cf-turnstile-response"] === "string"
          ? body["cf-turnstile-response"]
          : typeof body.turnstile_token === "string"
            ? body.turnstile_token
            : "";
      const token = rawToken.trim();
      if (!token || token.length > 2048) {
        throw new HttpError(403, "Bot verification required.", "turnstile_required");
      }
      const expectedHost = new URL(publicOrigin).hostname.toLowerCase();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      try {
        const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ secret: tsSecret, response: token, remoteip: clientIp }),
          signal: ctrl.signal,
        });
        if (!verifyRes.ok) {
          throw new HttpError(403, "Bot verification unavailable. Please retry.", "turnstile_failed");
        }
        const verifyJson = (await verifyRes.json().catch(() => ({}))) as {
          success?: boolean;
          action?: string;
          hostname?: string;
        };
        const returnedHost = (verifyJson.hostname || "").toLowerCase();
        if (
          !verifyJson.success ||
          (verifyJson.action && verifyJson.action !== "offer_claim") ||
          !returnedHost ||
          returnedHost !== expectedHost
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
    return jsonResponse(await claimOffer(env.DB, env, publicOrigin, body));
  }

  if (path === "/api/checkout/apply" && method === "POST") {
    const body = await readJsonObject<{ attempt_id?: string; code: string }>(request);
    return jsonResponse(await applyCode(env.DB, body.attempt_id || "", body.code || ""));
  }

  if (path === "/api/checkout/complete" && method === "POST") {
    if (checkoutMode === "stripe-test") {
      throw new HttpError(400, "Stripe Test Checkout is active; use /api/checkout/stripe-session.", "stripe_test_required");
    }
    const body = await readJsonObject<{ attempt_id?: string | null; code: string; test_card_last4?: string | null; card_number?: string }>(request);
    return jsonResponse(await completeCheckout(env.DB, body));
  }

  if (path === "/api/checkout/stripe-session" && method === "POST") {
    if (checkoutMode !== "stripe-test") {
      throw new HttpError(400, "Stripe Test Checkout is not enabled in this environment.", "bad_request");
    }
    const body = await readJsonObject<{ attempt_id?: string | null; code: string }>(request);
    const offer = await prepareStripeCheckoutOffer(env.DB, body.code || "", body.attempt_id);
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
    const sessionId = (url.searchParams.get("session_id") || "").trim();
    if (!sessionId.startsWith("cs_test_")) {
      throw new HttpError(400, "Valid Stripe test session_id (cs_test_...) is required.", "bad_request");
    }
    const existing = await getOrderReceiptByStripeSession(env.DB, sessionId);
    if (existing) return jsonResponse({ ok: true, status: "paid", receipt: existing });
    if (checkoutMode !== "stripe-test") throw new HttpError(404, "Order receipt not found.", "not_found");

    const session = await fetchStripeTestCheckoutSession(env.STRIPE_TEST_SECRET_KEY ?? "", sessionId);
    if (session.payment_status !== "paid") {
      return jsonResponse({ ok: false, status: session.payment_status, receipt: null }, 202);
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
      return jsonResponse({ error: "Method not allowed. Use POST.", code: "method_not_allowed" }, 405);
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
    let evt: {
      type?: string;
      livemode?: boolean;
      data?: {
        object?: {
          id?: string;
          payment_status?: string;
          livemode?: boolean;
          amount_total?: number | null;
          currency?: string | null;
          client_reference_id?: string | null;
          metadata?: Record<string, string>;
        };
      };
    };
    try {
      evt = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Invalid Stripe webhook JSON.", "bad_request");
    }
    if (evt.livemode !== false || (evt.data?.object && evt.data.object.livemode !== false)) {
      await bumpStripeWebhookHealth(env.DB, "rejected_livemode");
      throw new HttpError(403, "Live-mode Stripe events are forbidden on this test-only funnel.", "forbidden");
    }
    if (evt.type === "checkout.session.completed") {
      const obj = evt.data?.object;
      const offerId = obj?.metadata?.offer_id || obj?.client_reference_id || "";
      if (obj?.id?.startsWith("cs_test_") && obj.payment_status === "paid" && offerId) {
        const res = await recordStripeTestOrder(env.DB, {
          offerId,
          attemptId: obj.metadata?.attempt_id || null,
          stripeSessionId: obj.id,
          amountTotalCents: obj.amount_total ?? null,
          currency: obj.currency ?? null,
        });
        await bumpStripeWebhookHealth(env.DB, res.created ? "fulfilled_v2" : "duplicate_ignored");
        return jsonResponse({ ok: true, received: true, order_id: res.order_id, created: res.created });
      }
    }
    await bumpStripeWebhookHealth(env.DB, "ignored_event");
    return jsonResponse({ ok: true, received: true });
  }

  if (path.startsWith("/api/unsubscribe/") && (method === "GET" || method === "POST")) {
    const token = decodeUriParam(path.slice("/api/unsubscribe/".length));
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

    let parsed: { type?: string; data?: { email_id?: string; id?: string } };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Invalid webhook JSON.", "bad_request");
    }
    return jsonResponse(await handleResendWebhook(env.DB, parsed.type || "", parsed.data?.email_id || parsed.data?.id || ""));
  }

  if (path === "/api/team/report" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = url.searchParams.get("scope") === "real" ? "real" : "synthetic";
    if (scope === "real") return jsonResponse(await buildRealReport(env.DB));
    const [extraBatches, telemetry] = await Promise.all([
      getSyntheticExtraBatches(env.DB),
      getLiveTelemetry(env.DB),
    ]);
    return jsonResponse({ ...getCachedSyntheticReport(extraBatches), telemetry });
  }

  if (path === "/api/team/visitors" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = url.searchParams.get("scope") === "real" ? "real" : "synthetic";
    const q = url.searchParams.get("q") || "";
    if (scope === "real") return jsonResponse(await searchRealVisitors(env.DB, q));
    const extraBatches = await getSyntheticExtraBatches(env.DB);
    const bucketMs = Math.floor(Date.now() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
    return jsonResponse(callWasm("synthetic_visitors", { now_ms: bucketMs, extra_batches: extraBatches, query: q }));
  }

  if (path.startsWith("/api/team/visitor/") && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const email = decodeUriParam(path.slice("/api/team/visitor/".length));
    const scope = url.searchParams.get("scope") === "synthetic" ? "synthetic" : "real";
    if (scope === "synthetic") {
      const extraBatches = await getSyntheticExtraBatches(env.DB);
      const bucketMs = Math.floor(Date.now() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
      return jsonResponse(callWasm("synthetic_xray", { now_ms: bucketMs, extra_batches: extraBatches, email }));
    }
    return jsonResponse(await realVisitorXRay(env.DB, email));
  }

  if (path === "/api/team/simulate-step" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const [nextBatches, telemetry] = await Promise.all([
      incrementSyntheticExtraBatches(env.DB),
      getLiveTelemetry(env.DB),
    ]);
    return jsonResponse({ ...getCachedSyntheticReport(nextBatches), telemetry });
  }

  if (path === "/api/team/refit" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    return jsonResponse(await refitAndPersistRealPolicy(env.DB, true));
  }

  if (path === "/api/team/trigger-reminder" && method === "POST") {
    await verifyTeamAccess(request, env, clientIp);
    const body = await readJsonObject<{ email?: string }>(request);
    return jsonResponse(await sendDueReminders(env.DB, env, publicOrigin, body.email || null));
  }

  if (path === "/api/team/export" && method === "GET") {
    await verifyTeamAccess(request, env, clientIp);
    const scope = url.searchParams.get("scope") === "real" ? "real" : "synthetic";
    const dataset = url.searchParams.get("dataset") === "visitors" ? "visitors" : "intent";
    const format = url.searchParams.get("format") === "json" ? "json" : "csv";

    if (dataset === "visitors") {
      const extraBatches = scope === "synthetic" ? await getSyntheticExtraBatches(env.DB) : 0;
      const bucketMs = Math.floor(Date.now() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
      const res =
        scope === "real"
          ? await searchRealVisitors(env.DB, "")
          : callWasm<{ matches: Array<Record<string, unknown>> }>("synthetic_visitors", {
              now_ms: bucketMs,
              extra_batches: extraBatches,
              query: "",
            });
      if (format === "json") return jsonResponse(res);
      const csv = toCsv(res.matches, ["email", "offer_code", "discount_cents", "arm", "purchased", "unsubscribed", "source", "campaign", "ad_id", "offered_at"]);
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="orient-${scope}-visitors.csv"`,
          "Cache-Control": "private, no-store",
          ...SECURITY_HEADERS,
        },
      });
    }

    const rep: Record<string, unknown> =
      scope === "real"
        ? await buildRealReport(env.DB)
        : getCachedSyntheticReport(await getSyntheticExtraBatches(env.DB));
    const rows = (rep["intent_leaderboard"] as Array<Record<string, unknown>> | undefined) ?? [];
    if (format === "json") return jsonResponse({ scope, intent_leaderboard: rows });
    const csv = toCsv(rows, [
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
      "mature_random_n",
      "naive_misleading",
    ]);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="orient-${scope}-intent.csv"`,
        "Cache-Control": "private, no-store",
        ...SECURITY_HEADERS,
      },
    });
  }

  return jsonResponse({ error: "API route not found.", code: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health" && (request.method === "GET" || request.method === "HEAD")) {
        return jsonResponse({
          ok: true,
          mode: "test",
          checkout: effectiveCheckoutMode(env),
          team_protected: Boolean(env.TEAM_KEY?.trim()),
          service: "orient-sleep-cf-wasm",
          release: env.RELEASE_ID || "orient-v2-wasm",
        });
      }

      if (url.pathname.startsWith("/visit/") && (request.method === "GET" || request.method === "HEAD") && env.INVITE) {
        const candidate = url.pathname.slice("/visit/".length);
        if (await timingSafeEqualStr(candidate, env.INVITE)) {
          const dest = url.searchParams.get("view") === "team" ? "/team" : "/";
          url.searchParams.delete("view");
          return new Response(null, {
            status: 303,
            headers: {
              ...SECURITY_HEADERS,
              Location: `${dest}${url.search}`,
              "Set-Cookie": `__Host-orient=${env.INVITE}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`,
            },
          });
        }
      }

      const webhookOrPublic =
        url.pathname === "/api/health" ||
        url.pathname === "/api/stripe/webhook" ||
        url.pathname === "/api/webhooks/resend" ||
        url.pathname.startsWith("/api/unsubscribe/") ||
        url.pathname.startsWith("/unsubscribe/");

      if (String(env.SITE_ACCESS) === "invite" && env.INVITE && !webhookOrPublic) {
        const cookieVal = parseCookie(request.headers.get("Cookie"), "__Host-orient") || "";
        if (!(await timingSafeEqualStr(cookieVal, env.INVITE))) {
          return new Response("Private Orient Sleep preview. Open your invitation link to continue.", {
            status: 403,
            headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
          });
        }
      }

      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, url);
      }

      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (err) {
      if (err instanceof HttpError || err instanceof UpstreamHttpError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status);
      }
      if (err instanceof WasmDispatchError) {
        return jsonResponse({ error: err.message, code: "wasm_error" }, err.status);
      }
      console.error(
        JSON.stringify({
          event: "unhandled_worker_error",
          path: url.pathname,
          method: request.method,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return jsonResponse({ error: "Internal server error.", code: "internal_error" }, 500);
    }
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
        try {
          const rem = await sendDueReminders(env.DB, env, publicOrigin, null);
          const pol = await refitAndPersistRealPolicy(env.DB, false);
          console.log(
            JSON.stringify({
              event: "scheduled_maintenance_complete",
              reminders_checked: rem.checked_eligible,
              reminders_sent: rem.sent,
              policy_version: pol.policy_version,
              snapshot_saved: pol.snapshot_saved,
            })
          );
        } catch (err) {
          console.error(
            JSON.stringify({
              event: "scheduled_maintenance_failed",
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      })()
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
