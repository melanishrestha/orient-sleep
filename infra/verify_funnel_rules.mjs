// Proves the funnel's bookkeeping rules on the real Worker in workerd with a throwaway local D1.
// Stripe and Resend are stubbed here, so no key, network, mail or charge is involved.
// Usage: node infra/verify_funnel_rules.mjs   (needs apps/worker/node_modules)
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const workerDir = fileURLToPath(new URL("../apps/worker/", import.meta.url));
const require = createRequire(workerDir + "package.json");
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { unstable_readConfig } = require("wrangler");
const config = unstable_readConfig({ config: workerDir + "wrangler.jsonc" });

const DAY = 86_400_000;
const LOCAL = "http://127.0.0.1:8892";
const TEAM = { "X-Team-Key": "stub-team-key" };
const SVIX_KEY = Buffer.from("stub-svix-key-for-local-tests");

const bundle = require("esbuild").buildSync({
  entryPoints: [workerDir + "src/index.ts"],
  bundle: true, write: false, format: "esm", target: "es2022",
  external: ["*.wasm", "cloudflare:*", "node:*"],
}).outputFiles[0].text;

let outbound = () => new Response(null, { status: 500 });
const base = {
  PUBLIC_ORIGIN: "https://orientsleep.com", MAIL_MODE: "preview", RESULT_WRITER: "rules_fallback",
  CHECKOUT_MODE: "stripe-test", STRIPE_TEST_SECRET_KEY: "sk_test_stub", TEAM_KEY: TEAM["X-Team-Key"],
  RESEND_WEBHOOK_SECRET: "whsec_" + SVIX_KEY.toString("base64"),
};
const worker = (name, extra = {}) => ({
  name,
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
  modules: [
    { type: "ESModule", path: "index.js", contents: bundle },
    { type: "CompiledWasm", path: "orion_wasm.wasm", contents: readFileSync(workerDir + "src/orion_wasm.wasm") },
  ],
  bindings: { ...base, ...extra },
  d1Databases: { DB: "funnel-rules" },
  outboundService: (request) => outbound(request),
});
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  workers: [
    worker("main"),
    worker("mailer", { MAIL_MODE: "resend", RESEND_API_KEY: "stub", MAIL_FROM: "noreply@orientsleep.com" }),
    worker("typo", { CHECKOUT_MODE: "stripe_test" }),
  ],
}));

async function call(method, path, body, { status = 200, headers = {}, app = "main" } = {}) {
  const res = await (await mf.getWorker(app)).fetch(LOCAL + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, status, `${app} ${method} ${path}: ${text.slice(0, 400)}`);
  return (res.headers.get("Content-Type") ?? "").includes("json") ? JSON.parse(text) : text;
}
const post = (path, body = {}, options) => call("POST", path, body, options);
const team = (method, path, body, options) => call(method, path, body, { headers: TEAM, ...options });

async function quiz(visitor_id = null, steps = 7) {
  const visit = await post("/api/visit/start", { visitor_id });
  for (let step_index = 0; step_index < steps; step_index++) {
    await post("/api/quiz/answer", { attempt_id: visit.attempt_id, step_index, answer_index: 0 });
  }
  return visit;
}
const claim = (visit, email, options) =>
  post("/api/offer/claim", { attempt_id: visit.attempt_id, email, reminder_opt_in: true }, options);
const xray = (email) => team("POST", "/api/team/visitor", { email, scope: "real" });
const report = () => team("GET", "/api/team/report?scope=real");

let passed = 0;
const pass = (name) => { passed++; console.log(`ok   ${name}`); };

try {
  const db = await mf.getD1Database("DB", "main");
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
  const one = async (sql, ...args) => (await all(sql, ...args))[0];
  const countEvents = async (where, ...args) => (await one(`SELECT COUNT(*) AS n FROM v2_events WHERE ${where}`, ...args)).n;
  for (const file of readdirSync(workerDir + "migrations").sort()) {
    const sql = readFileSync(workerDir + "migrations/" + file, "utf8").replace(/^\s*--.*$/gm, "");
    for (const statement of sql.match(/\s*CREATE TRIGGER[\s\S]*?\bEND;|[^;]+;/gi) ?? []) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }

  // Reports count people, not attempts.
  const start = await report();
  await post("/api/landing", { utm_source: "Direct" });
  const first = await quiz();
  await claim(first, "counted@example.invalid");
  await claim(await quiz(), "counted@example.invalid"); // new tab
  await quiz(first.visitor_id); // same tab, never claimed
  await quiz(null, 2); // someone else who left
  const counted = await report();
  const stage = (rep, key) => rep.funnel_dropoff.stages.find((s) => s.stage_key === key).count;
  assert.equal(start.kpis.total_visits, 0);
  assert.deepEqual(
    ["visits", "quiz_started", "quiz_completed", "offer_claimed"].map((key) => stage(counted, key)), [3, 3, 2, 1]);
  assert.equal(counted.ad_attribution.reduce((n, ad) => n + ad.visits, 0), 3);
  assert.equal(counted.kpis.total_visits, 3);
  const onb = counted.onboarding;
  assert.equal(onb.basis.attempts, 4);
  assert.equal(onb.basis.extra_attempts_excluded, 2);
  assert.equal(onb.basis.people, 2);
  assert.equal(onb.basis.claimed, 1);
  assert.equal(onb.landing.views, 1);
  assert.equal(onb.landing.started.rate, null);
  assert.equal(onb.channels[0].steps[0].left.n, 0, "a fresh view cannot be a loss");
  pass("a retake by the same person adds no visit or completion");

  // A shared tab keeps two people apart.
  const alex = await quiz();
  await claim(alex, "first@example.invalid");
  const sam = await quiz(alex.visitor_id);
  const share = { visitor_id: sam.visitor_id, attempt_id: sam.attempt_id, event_type: "result_heatmap_tapped" };
  assert.equal((await post("/api/event", share)).recorded, true, "an attempt with no person yet is still logged");
  assert.equal((await one("SELECT person_id FROM v2_events WHERE attempt_id = ? AND event_type = ?", sam.attempt_id, share.event_type)).person_id, null);
  assert.ok(!(await xray("first@example.invalid")).events.some((e) => e.event_type === share.event_type));
  await claim(sam, "second@example.invalid");
  assert.ok((await xray("second@example.invalid")).events.some((e) => e.event_type === share.event_type));
  await post("/api/event", { ...share, attempt_id: alex.attempt_id });
  assert.ok((await xray("first@example.invalid")).events.some((e) => e.event_type === share.event_type));
  const shared = await report();
  assert.equal(shared.onboarding.basis.claimed, 3);
  assert.equal(shared.onboarding.basis.claimed, stage(shared, "offer_claimed"));
  pass("two people in one tab never share a timeline");

  const switched = await quiz();
  await post("/api/quiz/answer", { attempt_id: switched.attempt_id, step_index: 0, answer_index: 1 });
  const pending = await report();
  assert.equal(pending.onboarding.basis.finished, shared.onboarding.basis.finished);
  assert.equal(stage(pending, "quiz_completed"), stage(shared, "quiz_completed"));
  await post("/api/quiz/answer", { attempt_id: switched.attempt_id, step_index: 1, answer_index: 0 });
  assert.equal((await report()).onboarding.basis.finished, shared.onboarding.basis.finished + 1);
  pass("a replacement branch must be answered before the quiz counts as finished");

  // A retake returns the code and nothing private.
  const retake = await claim(await quiz(), "first@example.invalid");
  assert.equal(retake.code, (await xray("first@example.invalid")).offer.code);
  assert.ok(retake.is_retake_return === true && retake.redeemed === false);
  for (const key of ["retake_count", "reminder_opt_in", "unsubscribe_token", "email_preview_html"]) assert.ok(!(key in retake), key);
  assert.equal((await xray("first@example.invalid")).offer.retake_count, 1);
  assert.doesNotMatch(JSON.stringify(await xray("first@example.invalid")), /unsub_[0-9a-f]/);
  pass("a retake returns the code without retake count, opt-in or token; the X-Ray has no token");

  // The last answer and its events are saved together or not at all.
  const last = await quiz(null, 6);
  const finish = { attempt_id: last.attempt_id, step_index: 6, answer_index: 0 };
  await db.prepare("CREATE TRIGGER fail_completed BEFORE INSERT ON v2_events WHEN NEW.event_type = 'quiz_completed' BEGIN SELECT RAISE(ABORT, 'stub failure'); END").run();
  await post("/api/quiz/answer", finish, { status: 500 });
  const saved = () => one("SELECT completed_at, json_extract(answers_json, '$.6') AS a FROM v2_quiz_attempts WHERE id = ?", last.attempt_id);
  assert.deepEqual(await saved(), { completed_at: null, a: null });
  await db.prepare("DROP TRIGGER fail_completed").run();
  await Promise.all(Array.from({ length: 5 }, () => post("/api/quiz/answer", finish)));
  assert.equal((await saved()).a, 0);
  assert.equal(await countEvents("attempt_id = ? AND event_type = 'quiz_completed'", last.attempt_id), 1);
  const racing = await quiz(null, 0);
  const statuses = await Promise.all([0, 1, 2, 3].map(async (answer_index) => (await (await mf.getWorker("main")).fetch(LOCAL + "/api/quiz/answer", {
    method: "POST", body: JSON.stringify({ attempt_id: racing.attempt_id, step_index: 0, answer_index }),
  })).status));
  assert.ok(statuses.every((s) => s === 200 || s === 409), String(statuses));
  assert.equal(await countEvents("attempt_id = ? AND event_type = 'question_answered'", racing.attempt_id), statuses.filter((s) => s === 200).length);
  pass("answers and their events save together, and a lost race saves neither");

  // A resume link is not a code applied at checkout.
  const { code } = retake;
  const applied = () => countEvents("event_type IN ('code_applied', 'checkout_started')");
  const before = await applied();
  const resumed = await post("/api/checkout/apply", { code, resume: true });
  assert.ok(resumed.valid && resumed.code === code);
  assert.equal(await applied(), before);
  await post("/api/checkout/apply", { code });
  assert.equal(await countEvents("event_type = 'code_applied'"), 1);
  assert.equal(stage(await report(), "checkout_started"), 0);
  pass("a resume link logs nothing, a checkout apply logs one code_applied, neither starts a checkout");

  // Emails: local links locally, production links when mail is live, readable small print, no em dash.
  const mailed = await claim(sam, "second@example.invalid");
  for (const body of [mailed.email_preview_html, mailed.email_preview_text, mailed.checkout_url]) {
    assert.ok(body.includes(LOCAL) && !body.includes("https://orientsleep.com"));
    assert.doesNotMatch(body, /\u2014|&mdash;/);
  }
  assert.ok([...mailed.email_preview_html.matchAll(/font-size:([\d.]+)px/g)].every(([, px]) => Number(px) >= 12));
  const light = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const inks = [...mailed.email_preview_html.matchAll(/[";]color:(#[0-9a-f]{6})/g)].map(([, hex]) => hex).filter((hex) => hex !== "#ffffff");
  for (const hex of inks) assert.ok((light("#f7f7f7") + 0.05) / (light(hex) + 0.05) >= 4.5, `${hex} fails contrast`);
  assert.ok(inks.length > 8);

  // Reminders say what happened.
  let sentMail;
  const resend = (status) => async (request) => {
    sentMail = await request.json();
    return Response.json(status === 200 ? { id: "re_stub_1" } : { message: "stub" }, { status });
  };
  const remind = (email, app = "mailer") => team("POST", "/api/team/trigger-reminder", { email }, { app });
  const outcome = async (...args) => { const { status, reason } = await remind(...args); return [status, reason]; };
  outbound = resend(500);
  assert.deepEqual(await outcome("second@example.invalid"), ["failed", null]);
  outbound = resend(200);
  assert.deepEqual(await outcome("second@example.invalid"), ["sent", null]);
  assert.ok(sentMail.html.includes("https://orientsleep.com/checkout") && !sentMail.html.includes(LOCAL));
  assert.deepEqual(await outcome("second@example.invalid"), ["skipped", "already_sent"]);
  assert.deepEqual(await outcome("first@example.invalid", "main"), ["preview", null]);
  assert.deepEqual(await outcome("first@example.invalid", "main"), ["skipped", "already_previewed"]);
  assert.deepEqual(await outcome("nobody@example.invalid"), ["skipped", "not_eligible"]);
  pass("email links, type size and contrast; reminders report sent, preview, skipped or failed");

  // A redelivered webhook is logged once.
  const webhook = (id, type) => {
    const raw = JSON.stringify({ type, data: { email_id: "re_stub_1" } });
    const stamp = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", SVIX_KEY).update(`${id}.${stamp}.${raw}`).digest("base64");
    return post("/api/webhooks/resend", raw, { headers: { "svix-id": id, "svix-timestamp": stamp, "svix-signature": `v1,${sig}` } });
  };
  assert.equal((await webhook("msg_1", "email.opened")).recorded_event, "email_opened");
  await Promise.all([webhook("msg_1", "email.opened"), webhook("msg_1", "email.opened")]);
  assert.equal(await countEvents("event_type = 'email_opened'"), 1);
  await webhook("msg_2", "email.opened");
  assert.equal(await countEvents("event_type = 'email_opened'"), 2);
  pass("a redelivered email webhook is logged once");

  // Checkout: expired sessions, plain failure text, and a mistyped mode.
  const session = "cs_test_" + "a".repeat(12);
  const stripe = (status) => () => Response.json({ id: session, livemode: false, payment_status: "unpaid", status });
  for (const status of ["open", "expired"]) {
    outbound = stripe(status);
    const got = await call("GET", "/api/checkout/stripe-status?session_id=" + session, undefined, { status: 202 });
    assert.deepEqual([got.ok, got.status, got.session_status], [false, "unpaid", status]);
  }
  for (const [upstream, status] of [[400, 400], [500, 502]]) {
    outbound = () => Response.json({ error: { message: "SECRET-UPSTREAM-TEXT" } }, { status: upstream });
    assert.deepEqual(await post("/api/checkout/stripe-session", { code }, { status }),
      { error: "Payment could not open. No charge was made.", code: "stripe_session_failed" });
  }
  const orders = (await one("SELECT COUNT(*) AS n FROM v2_orders")).n;
  outbound = () => assert.fail("a mistyped mode must not reach Stripe");
  const health = await call("GET", "/api/health", undefined, { app: "typo", status: 503 });
  assert.deepEqual([health.ok, health.checkout, health.db_connected], [false, "misconfigured", true]);
  assert.equal((await call("GET", "/health", undefined, { app: "typo" })).ok, false);
  for (const path of ["complete", "stripe-session"]) {
    const refused = await post("/api/checkout/" + path, { code, test_card_last4: "4242" }, { app: "typo", status: 503 });
    assert.equal(refused.code, "checkout_misconfigured");
  }
  assert.equal((await one("SELECT COUNT(*) AS n FROM v2_orders")).n, orders);
  pass("expired sessions, plain failure text, and a mistyped CHECKOUT_MODE takes no order");

  // Live pricing: nothing moves without results; each version traces to one snapshot; days are real days.
  const refit = () => team("POST", "/api/team/refit", {});
  const state = () => all("SELECT * FROM v2_runtime_state WHERE key IN ('real_policy', 'refit_gate') ORDER BY key");
  const idle = await refit();
  assert.ok(idle.promoted === false && idle.mature_observations === 0 && idle.policy_version === "v1-prior" && idle.srm_reason);
  assert.deepEqual([await state(), await all("SELECT * FROM v2_policy_snapshots")], [[], []]);
  await db.prepare("UPDATE v2_offers SET issued_at = issued_at - ?").bind(8 * DAY).run();
  const [one1, two] = [await refit(), await refit()];
  assert.ok(one1.promoted && two.promoted && one1.policy_version !== two.policy_version);
  let history = (await report()).bandit_comparison.policy_history;
  assert.deepEqual(history.map((p) => [p.day_index, p.policy_version]), [[1, two.policy_version]]);
  await db.prepare("UPDATE v2_policy_snapshots SET created_at = created_at - ?").bind(3 * DAY).run();
  const later = await refit();
  history = (await report()).bandit_comparison.policy_history;
  assert.deepEqual(history.map((p) => p.day_index), [1, 4]);
  const priced = await quiz();
  await claim(priced, "priced@example.invalid");
  const traced = await all("SELECT s.weights_json FROM v2_offers o JOIN v2_policy_snapshots s ON s.policy_version = o.policy_version WHERE o.first_attempt_id = ?", priced.attempt_id);
  assert.equal(traced.length, 1);
  assert.equal(JSON.parse(traced[0].weights_json).policy_version, later.policy_version);
  assert.equal(JSON.parse(traced[0].weights_json).day_index, 4);
  pass("pricing updates need results, count real days, and every offer traces to one version");

  // The export opens cleanly in a spreadsheet.
  const csv = await team("GET", "/api/team/export?scope=real&dataset=visitors&format=csv");
  const [head, ...lines] = csv.trim().split("\n").map((line) => line.split(","));
  assert.ok(lines.length >= 4);
  for (const line of lines) {
    const row = Object.fromEntries(head.map((key, i) => [key, line[i]]));
    assert.match(row.discount_usd, /^(3|6|10)\.00$/);
    assert.match(row.discount_group, /^(Random discount|Smart pricing)$/);
    assert.match(row.offered_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
  pass("the visitor CSV has ISO dates, dollars and readable groups");

  // The sandbox counts every click and starts over when full.
  const click = () => team("POST", "/api/team/simulate-step");
  const batches = async () => JSON.parse((await one("SELECT value_json FROM v2_runtime_state WHERE key = 'synthetic_extra_batches'")).value_json).batches;
  await Promise.all(Array.from({ length: 6 }, click));
  assert.equal(await batches(), 6);
  await db.prepare("UPDATE v2_runtime_state SET value_json = '{\"batches\":21}' WHERE key = 'synthetic_extra_batches'").run();
  const full = await click();
  assert.equal(await batches(), 22);
  const restarted = await click();
  assert.equal(await batches(), 1);
  assert.ok(restarted.kpis.total_visits < full.kpis.total_visits && restarted.scope === "synthetic");
  pass("simulate counts simultaneous clicks and restarts at batch 1 when full");

  console.log(`ALL ${passed} FUNNEL RULE CHECKS PASSED`);
} finally {
  await mf.dispose();
}
