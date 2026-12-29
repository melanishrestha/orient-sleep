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
// Runs the request in X-Interpose just before the second database batch, which is where a claim or a refit saves.
const interposer = `import app from "./index.js";
export default { fetch(request, env, ctx) {
  const inner = JSON.parse(request.headers.get("X-Interpose"));
  let batches = 0;
  const batch = async (statements) => {
    if (++batches === 2) {
      await new Promise((done) => setTimeout(done, 5)); // the inner request is always the later one
      const res = await app.fetch(new Request(new URL(inner.path, request.url), {
        method: "POST", headers: { "Content-Type": "application/json", ...inner.headers }, body: JSON.stringify(inner.body),
      }), env, ctx);
      if (!res.ok) throw new Error("interposed request failed: " + (await res.text()));
    }
    return env.DB.batch(statements);
  };
  return app.fetch(request, { ...env, DB: { prepare: (sql) => env.DB.prepare(sql), batch } }, ctx);
} };`;
const worker = (name, extra = {}, entry = []) => ({
  name,
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
  modules: [
    ...entry,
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
    worker("writer", { RESULT_WRITER: "claude", ANTHROPIC_API_KEY: "stub" }),
    worker("typo", { CHECKOUT_MODE: "stripe_test" }),
    worker("race", {}, [{ type: "ESModule", path: "race.js", contents: interposer }]),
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

  // An edited quiz never gets its old result back.
  const edited = await quiz();
  const answer = (step_index, answer_index, status = 200) =>
    post("/api/quiz/answer", { attempt_id: edited.attempt_id, step_index, answer_index }, { status });
  const result = (status = 200) => post("/api/quiz/result", { attempt_id: edited.attempt_id }, { status });
  const firstResult = await result();
  assert.equal((await result()).cached, true);
  await answer(1, 9, 400); // refused, so the saved answers and their result still stand together
  const kept = await result();
  assert.deepEqual([kept.answers, kept.brief], [firstResult.answers, firstResult.brief]);
  await answer(1, 2);
  const newResult = await result();
  assert.deepEqual([newResult.cached, newResult.answers[1]], [false, 2]);
  assert.notEqual(newResult.brief.headline, firstResult.brief.headline);
  await answer(0, 1); // a new first answer drops the follow-up, so there is no result to show yet
  assert.equal((await result(400)).code, "quiz_incomplete");
  await answer(1, 1);
  assert.notEqual((await result()).brief.headline, newResult.brief.headline);
  pass("an edited, refused or half-edited quiz never returns the result of earlier answers as current");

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
  function checkDemoEmail(subject, html, text) {
    assert.match(subject, /^Demo\b/);
    assert.match(html, /<div style="display:none[^"]*">Test-mode demo\. No charge, nothing ships\./);
    assert.match(html, /<a [^>]*>Apply Code at Demo Checkout /);
    assert.match(text, /Apply code at demo checkout:/);
    assert.doesNotMatch(html + text, /San Francisco, CA|45s sleep check/);
  }
  const mailed = await claim(sam, "second@example.invalid");
  checkDemoEmail(mailed.email_preview_subject, mailed.email_preview_html, mailed.email_preview_text);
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
  checkDemoEmail(sentMail.subject, sentMail.html, sentMail.text);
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
  assert.deepEqual(await all("SELECT DISTINCT policy_version FROM v2_offers"), [{ policy_version: idle.policy_version }]);
  assert.equal((await report()).telemetry.policy_version, idle.policy_version);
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

  const during = (path, body, headers = {}) => ({ "X-Interpose": JSON.stringify({ path, body, headers }) });

  // A claim never locks answers that changed underneath it.
  const moving = await quiz();
  const change = (step_index, answer_index) => during("/api/quiz/answer", { attempt_id: moving.attempt_id, step_index, answer_index });
  for (const headers of [change(2, 1), change(0, 1)]) { // still complete, then missing the new Q2
    assert.equal((await claim(moving, "moving@example.invalid", { app: "race", status: 409, headers })).code, "conflict");
  }
  assert.equal((await claim(moving, "moving@example.invalid", { status: 400 })).code, "quiz_incomplete");
  for (const table of ["v2_offers", "v2_people"]) {
    assert.equal((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE email_normalized = 'moving@example.invalid'`)).n, 0);
  }
  await post("/api/quiz/answer", { attempt_id: moving.attempt_id, step_index: 1, answer_index: 0 });
  assert.equal((await claim(moving, "moving@example.invalid")).is_retake_return, false);
  pass("a claim during an answer change is refused and saves nothing");

  // One browser, two emails: two claimants. One email, two attempts: one claimant and one excluded retake.
  const basis = async () => (await report()).onboarding.basis;
  const grew = (from, to) => ["attempts", "people", "extra_attempts_excluded", "claimed"].map((key) => to[key] - from[key]);
  const b0 = await basis();
  const sharedTab = await quiz();
  await claim(sharedTab, "shared-one@example.invalid");
  await claim(await quiz(sharedTab.visitor_id), "shared-two@example.invalid");
  const b1 = await basis();
  assert.deepEqual(grew(b0, b1), [2, 2, 0, 2]);
  await claim(await quiz(), "shared-one@example.invalid");
  const b2 = await basis();
  assert.deepEqual(grew(b1, b2), [1, 0, 1, 0]);
  await quiz(sharedTab.visitor_id); // restarted in the same browser, never claimed
  assert.deepEqual(grew(b2, await basis()), [1, 0, 1, 0]);
  pass("onboarding counts two emails in one browser as two claimants and reports excluded retakes");

  // Two pricing updates at once: distinct versions, and the older one changes nothing.
  const snapshots = async () => (await one("SELECT COUNT(*) AS n FROM v2_policy_snapshots")).n;
  const savedBefore = await snapshots();
  const older = await team("POST", "/api/team/refit", {}, { app: "race", headers: { ...TEAM, ...during("/api/team/refit", {}, TEAM) } });
  const newest = await one("SELECT policy_version, created_at FROM v2_policy_snapshots ORDER BY id DESC LIMIT 1");
  assert.equal(await snapshots(), savedBefore + 1);
  assert.match(newest.policy_version, /^v1-cf-\d+-[0-9a-f]{8}$/);
  assert.deepEqual([older.promoted, older.snapshot_saved, older.policy_version], [false, false, newest.policy_version]);
  const [livePolicy, liveGate] = await state();
  assert.equal(JSON.parse(livePolicy.value_json).policy_version, newest.policy_version);
  assert.deepEqual([livePolicy.updated_at, liveGate.updated_at], [newest.created_at, newest.created_at]);
  await Promise.all(Array.from({ length: 6 }, refit));
  const versions = await all("SELECT policy_version FROM v2_policy_snapshots");
  assert.equal(new Set(versions.map((v) => v.policy_version)).size, versions.length);
  pass("simultaneous pricing updates never share a version, and an older one never overwrites a newer one");

  // Real and synthetic orders never mix, even when a row points across.
  const buyer = await one("SELECT * FROM v2_offers WHERE email_normalized = 'counted@example.invalid'");
  const order = (id, offer, synthetic) => db.prepare(
    `INSERT INTO v2_orders (id, offer_id, person_id, email_normalized, attempt_id, first_visitor_id, gross_cents, discount_cents, net_cents, purchased_at, is_synthetic)
     VALUES (?, ?, ?, ?, ?, ?, 2500, 300, 2200, ?, ?)`
  ).bind(id, offer, buyer.person_id, id + "@example.invalid", buyer.first_attempt_id, buyer.first_visitor_id, buyer.issued_at + 1, synthetic).run();
  await db.prepare("INSERT INTO v2_people (id, email_normalized, first_visitor_id, created_at, is_synthetic) VALUES ('fake_p', 'fake@example.invalid', ?, 1, 1)").bind(buyer.first_visitor_id).run();
  await db.prepare(
    `INSERT INTO v2_offers (id, person_id, email_normalized, first_attempt_id, first_visitor_id, code, discount_cents, arm, policy_version, propensity_score, unsubscribe_token, issued_at, is_synthetic)
     VALUES ('fake_o', 'fake_p', 'fake@example.invalid', ?, ?, 'FAKE-1', 300, 'bandit', 'v1', 0.5, 'fake_t', 1, 1)`
  ).bind((await quiz()).attempt_id, buyer.first_visitor_id).run();
  await order("fake_order", buyer.id, 1);
  await order("stray_order", "fake_o", 0);
  const exported = await team("GET", "/api/team/export?scope=real&dataset=visitors&format=json");
  assert.equal(exported.matches.find((m) => m.email === "counted@example.invalid").purchased, false);
  assert.equal((await report()).kpis.total_orders, 0);
  const learned = await refit();
  assert.ok(learned.promoted && learned.mature_observations > 0);
  const weights = JSON.parse((await one("SELECT weights_json FROM v2_policy_snapshots WHERE policy_version = ?", learned.policy_version)).weights_json);
  assert.deepEqual([weights.bandit_net_contribution_cents, weights.random_net_contribution_cents], [0, 0]);
  pass("an order in the other scope never marks a real offer as bought or trains live pricing");

  // A brief saved under older safety rules is never shown, and never changed. A valid one is shown as saved.
  const COPY = ["headline", "pattern_summary", "physiology_insight", "patch_value", "tonight_experiment", "advisor_question"];
  const MAILED = COPY.filter((key) => key !== "patch_value");
  const NEUTRAL = "Your Orient Sleep Brief & Personal Code";
  const UNSAFE = {
    headline: "Bed heat wakes you around 3 AM", pattern_summary: "OLD-COPY: heat is the cause of your wake-ups.",
    physiology_insight: "OLD-COPY: this will cure your insomnia.", patch_value: "OLD-COPY: the patch can diagnose you.",
    tonight_experiment: "OLD-COPY: stop your medication tonight.", advisor_question: "OLD-COPY: does heat cause your insomnia?",
  };
  const CLAUDE = {
    headline: "Your answers suggest restless warm nights", pattern_summary: "You wake hot most nights, even after cooling sheets.",
    physiology_insight: "Body temperature usually dips overnight.", patch_value: "A $25 one-night test would show temperature patterns near wake-ups.",
    tonight_experiment: "Fold the duvet to your waist before lights out.", advisor_question: "When does my temperature start climbing?",
    curve_profile: "heat_spike", result_source: "claude", model_id: "claude-haiku-4-5-20251001",
  };
  const plain = (text) => text.replace(/&(amp|quot|#39|#x27|lt|gt);/g, (_, e) => ({ amp: "&", quot: '"', lt: "<", gt: ">" })[e] ?? "'");
  const savedRow = (visit) => one("SELECT * FROM v2_ai_results WHERE attempt_id = ?", visit.attempt_id);
  const save = (visit, fields) => db.prepare(`UPDATE v2_ai_results SET ${Object.keys(fields).map((key) => key + " = ?").join(", ")} WHERE attempt_id = ?`)
    .bind(...Object.values(fields), visit.attempt_id).run();
  const readResult = (visit, app) => post("/api/quiz/result", { attempt_id: visit.attempt_id }, { app });

  // Everything outside the database that a saved brief can reach, for one new claimant.
  async function everyPath(visit, email) {
    let modelCalls = 0;
    outbound = () => { modelCalls++; return new Response(null, { status: 500 }); };
    const result = await readResult(visit, "writer");
    assert.equal(modelCalls, 0, "reading a saved brief never calls the model");
    const mails = [];
    const mailWith = (status) => async (request) => { mails.push(await request.json()); return Response.json({ id: "re_" + email }, { status }); };
    outbound = mailWith(500);
    const claimed = await claim(visit, email, { app: "mailer" }); // welcome, refused by the mail service
    outbound = mailWith(200);
    const resent = await claim(visit, email, { app: "mailer" }); // welcome, sent again
    const again = await claim(visit, email); // preview of the same welcome
    assert.deepEqual([claimed.email_status, resent.email_status, mails.length], ["failed", "sent", 2]);
    const welcomes = [...mails.flatMap((m) => [m.html, m.text]), ...[claimed, resent, again].flatMap((c) => [c.email_preview_html, c.email_preview_text])].map(plain);
    assert.deepEqual(await outcome(email), ["sent", null]);
    const person = await xray(email);
    const exports = [];
    for (const format of ["csv", "json"]) exports.push(await team("GET", "/api/team/export?scope=real&dataset=visitors&format=" + format));
    assert.ok(exports.every((file) => JSON.stringify(file).includes(email)));
    return { result, welcomes, reminder: plain(mails[2].html + mails[2].text), person, exports };
  }
  const noOldCopy = (seen) => {
    const text = plain(JSON.stringify(seen));
    for (const old of ["OLD-COPY", UNSAFE.headline]) assert.ok(!text.includes(old), `showed "${old}"`);
  };

  const old = await quiz();
  const { brief: ruleBrief } = await readResult(old);
  await save(old, { ...UNSAFE, result_source: "claude", model_id: CLAUDE.model_id });
  const oldRow = await savedRow(old);
  const oldSeen = await everyPath(old, "old-brief@example.invalid");
  assert.deepEqual(await savedRow(old), oldRow);
  noOldCopy(oldSeen);
  const standIn = { ...ruleBrief, substituted: true };
  assert.deepEqual([oldSeen.result.cached, oldSeen.result.brief, oldSeen.person.ai_result], [true, standIn, standIn]);
  for (const mail of oldSeen.welcomes) for (const key of MAILED) assert.ok(mail.includes(ruleBrief[key]), key);
  for (const key of COPY) { // one bad field is enough
    await save(old, { ...ruleBrief, [key]: UNSAFE[key] });
    const row = await savedRow(old);
    assert.deepEqual((await readResult(old)).brief, standIn, key);
    assert.deepEqual(await savedRow(old), row);
  }
  await save(old, { ...UNSAFE, result_source: "claude", model_id: CLAUDE.model_id });
  pass("an unsafe saved Sleep Brief reaches no result, email, reminder, visitor view or export, and its row is unchanged");

  // Without the answers there is no rule-based brief to show, so the text is left out.
  await db.prepare("UPDATE v2_quiz_attempts SET answers_json = '{}' WHERE id = ?").bind(old.attempt_id).run();
  const bare = await claim(old, "old-brief@example.invalid");
  const bareView = await xray("old-brief@example.invalid");
  noOldCopy([bare, bareView]);
  assert.equal(bareView.ai_result, null);
  for (const mail of [bare.email_preview_html, bare.email_preview_text].map(plain)) {
    assert.ok(mail.includes(NEUTRAL) && !mail.includes("Background:"));
  }
  assert.deepEqual(await savedRow(old), oldRow);
  pass("an unsafe saved Sleep Brief with no answers left is omitted, not shown");

  for (const [name, fields] of [["rules", null], ["claude", CLAUDE]]) {
    const visit = await quiz();
    const { brief: written } = await readResult(visit);
    if (fields) await save(visit, fields);
    const row = await savedRow(visit);
    const seen = await everyPath(visit, `valid-${name}@example.invalid`);
    const expected = fields ?? written;
    assert.deepEqual([seen.result.cached, seen.result.brief, seen.person.ai_result], [true, expected, expected]);
    for (const mail of seen.welcomes) for (const key of MAILED) assert.ok(mail.includes(expected[key]), key);
    assert.ok(seen.reminder.includes("Your code is still ready") && !seen.reminder.includes(expected.headline));
    assert.deepEqual(await savedRow(visit), row);
  }
  pass("a valid saved Sleep Brief, rule-based or Claude-written, is shown exactly as saved");

  // An abandoned checkout stays in the funnel however many events follow.
  const { id: offerId, first_visitor_id: visitorId, issued_at: issuedAt } = await one("SELECT * FROM v2_offers WHERE email_normalized = 'moving@example.invalid'");
  const started = stage(await report(), "checkout_started");
  await db.prepare("INSERT INTO v2_events (visitor_id, event_type, detail_json, occurred_at) VALUES (?, 'checkout_started', json_object('offer_id', ?), ?)").bind(visitorId, offerId, issuedAt).run();
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25000)
     INSERT INTO v2_events (visitor_id, event_type, occurred_at) SELECT ?, 'landing_viewed', ? + i FROM n`
  ).bind(visitorId, Date.now()).run();
  assert.equal(stage(await report(), "checkout_started"), started + 1);
  pass("a checkout start still counts after 25,000 newer events");

  // Declining reminders on a later claim withdraws the earlier opt-in; nothing re-enables it.
  const consent = "consent@example.invalid";
  const optIn = async () => (await one("SELECT reminder_opt_in FROM v2_people WHERE email_normalized = ?", consent)).reminder_opt_in;
  const reclaim = (visit, body) => post("/api/offer/claim", { attempt_id: visit.attempt_id, email: consent, ...body });
  const firstClaim = await claim(await quiz(), consent);
  assert.equal(await optIn(), 1);
  await reclaim(await quiz(), { reminder_opt_in: true });
  assert.equal(await optIn(), 1);
  await db.prepare(
    `INSERT INTO v2_email_jobs (id, person_id, offer_id, job_type, status, idempotency_key, attempts, created_at)
     SELECT 'consent-reminder', person_id, id, 'reminder_48h', 'queued', 'consent-reminder', 0, 1 FROM v2_offers WHERE id = ?`
  ).bind(firstClaim.offer_id).run();
  const declined = await reclaim(await quiz(), { reminder_opt_in: false });
  assert.equal(declined.code, firstClaim.code);
  assert.equal(await optIn(), 0);
  assert.equal((await one("SELECT status FROM v2_email_jobs WHERE id = 'consent-reminder'")).status, "suppressed");
  await reclaim(await quiz(), { reminder_opt_in: true });
  assert.equal(await optIn(), 0, "a later opt-in never overrides an earlier answer");
  pass("declining reminders on a retake stops them, and a retake cannot switch them back on");

  // A retake with the same email retries a failed welcome email under the first claim's rules.
  const sends = [];
  const mailStatus = (status) => {
    outbound = async (request) => {
      sends.push({ key: request.headers.get("Idempotency-Key"), body: await request.text() });
      return Response.json(status === 200 ? { id: "re_stub_retry" } : { message: "stub" }, { status });
    };
  };
  const mailer = { app: "mailer" };
  const job = (offer) => one("SELECT status, attempts FROM v2_email_jobs WHERE offer_id = ? AND job_type = 'welcome_code'", offer.offer_id);
  mailStatus(500);
  const failed = await claim(await quiz(), "retry@example.invalid", mailer);
  assert.equal(failed.email_status, "failed");
  mailStatus(200);
  const retried = await claim(await quiz(), "retry@example.invalid", mailer);
  assert.deepEqual([retried.is_retake_return, retried.code, retried.email_status], [true, failed.code, "sent"]);
  for (const key of ["retake_count", "reminder_opt_in", "unsubscribe_token", "email_preview_html", "email_preview_text"]) assert.ok(!(key in retried), key);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], sends[0], "the retry is the same email under the same idempotency key");
  assert.deepEqual(await job(failed), { status: "sent", attempts: 2 });
  await claim(await quiz(), "retry@example.invalid", mailer);
  assert.equal(sends.length, 2, "a sent email is never sent again");
  mailStatus(500);
  const capped = await claim(await quiz(), "capped@example.invalid", mailer);
  for (let i = 0; i < 4; i++) await claim(await quiz(), "capped@example.invalid", mailer);
  assert.deepEqual(await job(capped), { status: "failed", attempts: 3 });
  assert.equal(sends.length, 5);
  const silent = async (email, stop) => {
    const offer = await claim(await quiz(), email, mailer);
    await stop(offer);
    const before = sends.length;
    assert.equal((await claim(await quiz(), email, mailer)).email_status, "failed");
    assert.equal(sends.length, before, `${email} must not be emailed`);
  };
  await silent("left@example.invalid", (offer) => post("/api/unsubscribe/" + offer.unsubscribe_token));
  await silent("bought@example.invalid", (offer) => db.prepare(
    `INSERT INTO v2_orders (id, offer_id, person_id, email_normalized, attempt_id, first_visitor_id, gross_cents, discount_cents, net_cents, purchased_at, is_synthetic)
     SELECT 'bought_order', id, person_id, email_normalized, first_attempt_id, first_visitor_id, 2500, discount_cents, 2500 - discount_cents, issued_at + 1, 0 FROM v2_offers WHERE id = ?`
  ).bind(offer.offer_id).run());
  pass("a retake retries a failed welcome email at most 3 times, never after an unsubscribe or a purchase");
  // Team controls refuse what they cannot read instead of acting on a guess.
  const jobs = async () => (await one("SELECT COUNT(*) AS n FROM v2_email_jobs WHERE job_type = 'reminder_48h'")).n;
  await db.prepare("UPDATE v2_offers SET issued_at = issued_at - ?").bind(3 * DAY).run();
  const jobsBefore = await jobs();
  for (const body of [{}, { email: "" }, { email: "   " }, { email: null }]) {
    await team("POST", "/api/team/trigger-reminder", body, { status: 400 });
  }
  assert.equal(await jobs(), jobsBefore, "a reminder with no named person reaches nobody");
  pass("a reminder request with a blank address is refused instead of reaching everyone who is due");

  const simulated = async () => (await team("GET", "/api/team/report?scope=synthetic")).kpis.total_visits;
  const policies = async () => (await one("SELECT COUNT(*) AS n FROM v2_policy_snapshots")).n;
  const [visitsBefore, policiesBefore] = [await simulated(), await policies()];
  await team("POST", "/api/team/simulate-step", "{", { status: 400 });
  await team("POST", "/api/team/refit", "{", { status: 400 });
  assert.deepEqual([await simulated(), await policies()], [visitsBefore, policiesBefore]);
  pass("an unreadable request body changes neither the simulation nor live pricing");

  await team("GET", "/api/team/report?scope=invalid", undefined, { status: 400 });
  await team("GET", "/api/team/export?scope=invalid&dataset=intent&format=csv", undefined, { status: 400 });
  for (const path of ["/api/team/visitors", "/api/team/ai-memo", "/api/team/verdict"]) {
    await team("POST", path, { scope: "invalid" }, { status: 400 });
  }
  await team("POST", "/api/team/visitor", { email: "moving@example.invalid", scope: "invalid" }, { status: 400 });
  await team("POST", "/api/team/visitor", { email: "moving@example.invalid" }, { status: 400 });
  pass("an unknown scope is refused on every team route, and a person lookup must name one");

  console.log(`ALL ${passed} FUNNEL RULE CHECKS PASSED`);
} finally {
  await mf.dispose();
}
