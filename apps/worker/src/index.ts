import { timingSafeEqualStr, verifySvixSignature } from "./crypto";
import {
  applyCode,
  buildRealReport,
  claimOffer,
  completeCheckout,
  generateOrGetResult,
  getSyntheticExtraBatches,
  handleResendWebhook,
  HttpError,
  incrementSyntheticExtraBatches,
  QUIZ_VERSION,
  realVisitorXRay,
  recordAnswer,
  refitAndPersistRealPolicy,
  searchRealVisitors,
  sendDueReminders,
  startVisit,
  TEST_PRICE_CENTS,
  unsubscribeByToken,
} from "./db";
import { isAiLive, isEmailLive } from "./integrations";
import { callWasm, WasmDispatchError } from "./wasm";

interface SecretBindings {
  RESEND_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  RESEND_WEBHOOK_SECRET?: string;
  TEAM_KEY?: string;
  INVITE?: string;
  RELEASE_ID?: string;
}

type WorkerEnv = Env & SecretBindings;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function withSecurityHeaders(res: Response, extra?: Record<string, string>): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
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

async function readJsonBody<T>(request: Request, maxBytes = 65_536): Promise<T> {
  const contentLen = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new HttpError(413, "Request payload too large.", "payload_too_large");
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new HttpError(413, "Request payload too large.", "payload_too_large");
  }
  try {
    return (text.trim() ? JSON.parse(text) : {}) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON request body.", "bad_request");
  }
}

async function verifyTeamAccess(request: Request, env: WorkerEnv): Promise<void> {
  if (String(env.REQUIRE_TEAM_KEY || "false").toLowerCase() !== "true") return;
  const expected = env.TEAM_KEY?.trim();
  if (!expected) return;
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerKey = (request.headers.get("X-Team-Key") || "").trim();
  const supplied = bearer || headerKey;
  if (!(await timingSafeEqualStr(supplied, expected))) {
    throw new HttpError(401, "Valid TEAM_KEY Bearer token required.", "unauthorized");
  }
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      return trimmed.slice(name.length + 1);
    }
  }
  return null;
}

async function checkRateLimit(
  limiter: RateLimit | undefined,
  key: string,
  message: string
): Promise<void> {
  if (!limiter) return;
  const res = await limiter.limit({ key });
  if (!res.success) {
    throw new HttpError(429, message, "rate_limited");
  }
}

async function handleApi(
  request: Request,
  env: WorkerEnv,
  url: URL
): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const publicOrigin = (env.PUBLIC_ORIGIN || url.origin).trim().replace(/\/+$/, "");
  const clientIp = request.headers.get("CF-Connecting-IP") || "local";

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
      const c = callWasm<{ total_steps: number }>("constants");
      wasmOk = c.total_steps === 7;
    } catch {
      wasmOk = false;
    }
    const ok = dbOk && wasmOk;
    return jsonResponse(
      {
        ok,
        service: "orient-sleep-cf-wasm",
        mode: "test",
        checkout: "test_builtin",
        db_connected: dbOk,
        wasm_ready: wasmOk,
        release: env.RELEASE_ID || "cf-wasm-v2",
      },
      ok ? 200 : 503
    );
  }

  if (path === "/api/config" && method === "GET") {
    return jsonResponse({
      quiz_version: QUIZ_VERSION,
      list_price_cents: TEST_PRICE_CENTS,
      discount_tiers_cents: [300, 600, 1000],
      email_live: isEmailLive(env),
      ai_live: isAiLive(env),
      checkout_mode: "test_builtin",
    });
  }

  if (path === "/api/quiz/schema" && method === "GET") {
    return jsonResponse(callWasm("quiz_schema"));
  }

  // Rate limit API mutations in production when Cloudflare RateLimit bindings are active.
  if (method === "POST" && path !== "/api/webhooks/resend") {
    await checkRateLimit(
      env.REQUESTS,
      clientIp,
      "Too many requests. Please wait a moment and try again."
    );
  }

  if (path === "/api/visit/start" && method === "POST") {
    const body = await readJsonBody<{
      visitor_id?: string | null;
      attribution?: {
        utm_source?: string | null;
        utm_medium?: string | null;
        utm_campaign?: string | null;
        utm_content?: string | null;
        ad_id?: string | null;
        referrer?: string | null;
      } | null;
    }>(request);
    const attr = { ...(body.attribution ?? {}) };
    if (!attr.utm_source?.trim()) attr.utm_source = url.searchParams.get("utm_source");
    if (!attr.utm_medium?.trim()) attr.utm_medium = url.searchParams.get("utm_medium");
    if (!attr.utm_campaign?.trim()) attr.utm_campaign = url.searchParams.get("utm_campaign");
    if (!attr.utm_content?.trim()) attr.utm_content = url.searchParams.get("utm_content");
    if (!attr.ad_id?.trim()) attr.ad_id = url.searchParams.get("ad_id") || url.searchParams.get("ad");
    return jsonResponse(await startVisit(env.DB, { visitor_id: body.visitor_id, attribution: attr }));
  }

  if (path === "/api/quiz/answer" && method === "POST") {
    const body = await readJsonBody<{
      attempt_id: string;
      step_index: number;
      answer_index: number;
      latency_ms?: number | null;
    }>(request);
    return jsonResponse(await recordAnswer(env.DB, body));
  }

  if (path === "/api/quiz/result" && method === "POST") {
    const body = await readJsonBody<{ attempt_id: string }>(request);
    return jsonResponse(await generateOrGetResult(env.DB, env, body.attempt_id));
  }

  if (path === "/api/offer/claim" && method === "POST") {
    await checkRateLimit(
      env.CLAIMS,
      clientIp,
      "Please wait a minute before requesting another email."
    );
    const body = await readJsonBody<{
      attempt_id: string;
      email: string;
      reminder_opt_in?: boolean;
    }>(request);
    return jsonResponse(await claimOffer(env.DB, env, publicOrigin, body));
  }

  if (path === "/api/checkout/apply" && method === "POST") {
    const body = await readJsonBody<{ attempt_id?: string; code: string }>(request);
    return jsonResponse(await applyCode(env.DB, body.attempt_id || "", body.code || ""));
  }

  if (path === "/api/checkout/complete" && method === "POST") {
    const body = await readJsonBody<{
      attempt_id?: string | null;
      code: string;
      test_card_last4?: string | null;
      card_number?: string;
      card_exp?: string;
      card_cvc?: string;
      cardholder_name?: string;
    }>(request);
    return jsonResponse(await completeCheckout(env.DB, body));
  }

  if (path.startsWith("/api/unsubscribe/") && (method === "GET" || method === "POST")) {
    const token = decodeURIComponent(path.slice("/api/unsubscribe/".length));
    return jsonResponse(await unsubscribeByToken(env.DB, token));
  }

  if (path === "/api/webhooks/resend" && method === "POST") {
    const rawBody = await request.text();
    const secret = env.RESEND_WEBHOOK_SECRET?.trim();
    if (secret) {
      const valid = await verifySvixSignature(
        secret,
        request.headers.get("svix-id") || "",
        request.headers.get("svix-timestamp") || "",
        request.headers.get("svix-signature") || "",
        rawBody
      );
      if (!valid) {
        throw new HttpError(401, "Invalid or expired Resend webhook signature.", "unauthorized");
      }
    } else if (isEmailLive(env)) {
      throw new HttpError(
        401,
        "RESEND_WEBHOOK_SECRET must be configured when live email delivery is enabled.",
        "unauthorized"
      );
    }
    let parsed: { type?: string; data?: { email_id?: string; id?: string } };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Invalid webhook JSON.", "bad_request");
    }
    const msgId = parsed.data?.email_id || parsed.data?.id || "";
    return jsonResponse(await handleResendWebhook(env.DB, parsed.type || "", msgId));
  }

  if (path === "/api/team/report" && method === "GET") {
    await verifyTeamAccess(request, env);
    const scope = url.searchParams.get("scope") || "synthetic";
    if (scope === "real") {
      return jsonResponse(await buildRealReport(env.DB));
    }
    const extraBatches = await getSyntheticExtraBatches(env.DB);
    return jsonResponse(
      callWasm("synthetic_report", { now_ms: Date.now(), extra_batches: extraBatches })
    );
  }

  if (path === "/api/team/visitors" && method === "GET") {
    await verifyTeamAccess(request, env);
    const scope = url.searchParams.get("scope") || "synthetic";
    const q = url.searchParams.get("q") || "";
    if (scope === "real") {
      return jsonResponse(await searchRealVisitors(env.DB, q));
    }
    const extraBatches = await getSyntheticExtraBatches(env.DB);
    return jsonResponse(
      callWasm("synthetic_visitors", {
        now_ms: Date.now(),
        extra_batches: extraBatches,
        query: q,
      })
    );
  }

  if (path.startsWith("/api/team/visitor/") && method === "GET") {
    await verifyTeamAccess(request, env);
    const email = decodeURIComponent(path.slice("/api/team/visitor/".length));
    const scope = url.searchParams.get("scope") || "real";
    if (scope === "synthetic") {
      const extraBatches = await getSyntheticExtraBatches(env.DB);
      return jsonResponse(
        callWasm("synthetic_xray", {
          now_ms: Date.now(),
          extra_batches: extraBatches,
          email,
        })
      );
    }
    return jsonResponse(await realVisitorXRay(env.DB, email));
  }

  if (path === "/api/team/simulate-step" && method === "POST") {
    await verifyTeamAccess(request, env);
    const nextBatches = await incrementSyntheticExtraBatches(env.DB);
    return jsonResponse(
      callWasm("synthetic_report", { now_ms: Date.now(), extra_batches: nextBatches })
    );
  }

  if (path === "/api/team/trigger-reminder" && method === "POST") {
    await verifyTeamAccess(request, env);
    const body = await readJsonBody<{ email: string }>(request);
    return jsonResponse(await sendDueReminders(env.DB, env, publicOrigin, body.email || null));
  }

  return jsonResponse({ error: "API route not found.", code: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      // Preserve legacy Codex /health route for existing monitors.
      if (url.pathname === "/health" && (request.method === "GET" || request.method === "HEAD")) {
        return jsonResponse({
          ok: true,
          mode: "test",
          checkout: "test_builtin",
          service: "orient-sleep-cf-wasm",
          release: env.RELEASE_ID || "cf-wasm-v2",
        });
      }

      // Preserve legacy Codex /visit/<invite> invitation redirect if INVITE secret is set.
      if (
        url.pathname.startsWith("/visit/") &&
        (request.method === "GET" || request.method === "HEAD") &&
        env.INVITE
      ) {
        const candidate = url.pathname.slice("/visit/".length);
        if (await timingSafeEqualStr(candidate, env.INVITE)) {
          const dest = url.searchParams.get("view") === "team" ? "/team" : "/";
          url.searchParams.delete("view");
          const qs = url.search ? url.search : "";
          return new Response(null, {
            status: 303,
            headers: {
              ...SECURITY_HEADERS,
              Location: `${dest}${qs}`,
              "Set-Cookie": `__Host-orient=${env.INVITE}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`,
            },
          });
        }
      }

      // Optional invite-only mode only if SITE_ACCESS is explicitly set to "invite".
      if (
        String(env.SITE_ACCESS) === "invite" &&
        env.INVITE &&
        !url.pathname.startsWith("/api/unsubscribe/") &&
        !url.pathname.startsWith("/unsubscribe/") &&
        url.pathname !== "/api/health"
      ) {
        const cookieVal = parseCookie(request.headers.get("Cookie"), "__Host-orient") || "";
        if (!(await timingSafeEqualStr(cookieVal, env.INVITE))) {
          return new Response(
            "Private Orient Sleep preview. Open your invitation link to continue.",
            {
              status: 403,
              headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
            }
          );
        }
      }

      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, url);
      }

      // Serve React SPA & static files via Cloudflare Workers Static Assets binding.
      const assetRes = await env.ASSETS.fetch(request);
      return withSecurityHeaders(assetRes);
    } catch (err) {
      if (err instanceof HttpError) {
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

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const publicOrigin = (env.PUBLIC_ORIGIN || "https://orientsleep.com").trim();
    ctx.waitUntil(
      (async () => {
        try {
          const rem = await sendDueReminders(env.DB, env, publicOrigin, null);
          await refitAndPersistRealPolicy(env.DB);
          console.log(
            JSON.stringify({
              event: "scheduled_maintenance_complete",
              reminders_checked: rem.checked_eligible,
              reminders_sent: rem.sent,
              reminders_preview: rem.preview,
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
