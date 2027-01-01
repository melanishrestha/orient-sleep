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

  const secondTry = await quiz();
  const owned = await claim(secondTry, "first@example.invalid");
  for (const email of ["second@example.invalid", "never-issued@example.invalid"]) {
    assert.equal((await claim(secondTry, email, { status: 409 })).code, "attempt_already_claimed");
  }
  assert.equal((await claim(secondTry, "first@example.invalid")).code, owned.code);
  assert.equal(await countEvents("attempt_id = ? AND event_type = 'retake_detected'", secondTry.attempt_id), 1);
  for (const email of ["second@example.invalid", "never-issued@example.invalid"]) {
    const competing = await quiz();
    const headers = during("/api/offer/claim", { attempt_id: competing.attempt_id, email: "first@example.invalid" });
    assert.equal((await claim(competing, email, { app: "race", headers, status: 409 })).code, "attempt_already_claimed");
    assert.equal((await claim(competing, "first@example.invalid")).code, owned.code);
  }
  assert.equal(await one("SELECT id FROM v2_people WHERE email_normalized = 'never-issued@example.invalid'"), undefined);
  pass("a retake cannot claim another email's new or existing offer, even during a concurrent claim");

  // Freeze the report clock across reads, including the simulation cache bucket and the exact seven-day boundary.
  const clock = Date.UTC(2026, 11, 29, 12);
  const fixedWorker = worker("main", {}, [{ type: "ESModule", path: "fixed.js", contents:
    `import app from "./index.js"; Date.now = () => ${clock}; export default app;` }]);
  await mf.setOptions(convertV4MiniflareOptions({ cf: false, workers: [fixedWorker] }));
  const scopeDb = await mf.getD1Database("DB", "main");
  const run = (sql, ...args) => scopeDb.prepare(sql).bind(...args).run();
  const select = (sql, ...args) => scopeDb.prepare(sql).bind(...args).first();
  // Discard earlier fixtures in this throwaway D1, keeping the migrated schema.
  for (const table of ["orders", "email_jobs", "events", "offers", "ai_results", "question_exposures", "quiz_attempts",
                       "people", "visitors", "policy_snapshots", "runtime_state", "landing_views"]) {
    await run(`DELETE FROM v2_${table}`);
  }
  const download = (scope, dataset, format) => team("GET", `/api/team/export?scope=${scope}&dataset=${dataset}&format=${format}`);
  const snapshot = async (scope) => {
    const visitors = await team("POST", "/api/team/visitors", { scope, q: "" });
    const email = visitors.matches[0].email;
    return {
      report: await team("GET", "/api/team/report?scope=" + scope), visitors,
      person: await team("POST", "/api/team/visitor", { scope, email }),
      visitorsJson: await download(scope, "visitors", "json"), visitorsCsv: await download(scope, "visitors", "csv"),
      intentJson: await download(scope, "intent", "json"), intentCsv: await download(scope, "intent", "csv"),
      memo: await team("POST", "/api/team/ai-memo", { scope }), verdict: await team("POST", "/api/team/verdict", { scope }),
    };
  };
  const simBefore = await snapshot("synthetic");
  const liveEmail = "isolation@example.invalid";
  const liveVisit = await quiz();
  const liveOffer = await claim(liveVisit, liveEmail);
  await run("UPDATE v2_offers SET issued_at = ?", clock - 8 * DAY);
  const plantOrder = (id, offer, flag) => run(
    `INSERT INTO v2_orders (id, offer_id, person_id, email_normalized, attempt_id, first_visitor_id, gross_cents, discount_cents, net_cents, purchased_at, is_synthetic)
     SELECT ?, id, person_id, email_normalized, first_attempt_id, first_visitor_id, 2500, discount_cents, 2500-discount_cents, issued_at+1, ?
     FROM v2_offers WHERE id = ?`, id, flag, offer);
  await plantOrder("live_sale", liveOffer.offer_id, 0);
  const liveState = async () => select(`SELECT (SELECT COUNT(*) FROM v2_email_jobs) AS jobs,
    (SELECT COUNT(*) FROM v2_policy_snapshots) AS snapshots, (SELECT COUNT(*) FROM v2_runtime_state) AS state`);
  const beforeActions = await liveState();
  for (const path of ["refit", "trigger-reminder"]) {
    await team("POST", "/api/team/" + path, { scope: "synthetic", email: liveEmail }, { status: 400 });
    await team("POST", "/api/team/" + path + "?scope=synthetic", { email: liveEmail }, { status: 400 });
  }
  assert.deepEqual(await liveState(), beforeActions);
  assert.deepEqual(await snapshot("synthetic"), simBefore);
  pass("live offers, orders, mail and events cannot change simulated reports, visitors, exports or AI, and simulated actions cannot refit or remind");

  await run("DELETE FROM v2_orders");
  const refitFacts = async () => {
    const { policy_version, ...gate } = await refit();
    assert.ok(gate.promoted && gate.mature_observations === 1);
    const { weights_json } = await select("SELECT weights_json FROM v2_policy_snapshots WHERE policy_version = ?", policy_version);
    const { policy_version: version, ...weights } = JSON.parse(weights_json);
    assert.equal(version, policy_version);
    return { gate, weights };
  };
  const beforeFit = await refitFacts();
  const beforeLive = await snapshot("real");
  const noisyVisit = await quiz();
  await claim(noisyVisit, "noise@example.invalid");
  for (const [table, column] of [["visitors", "id"], ["quiz_attempts", "visitor_id"], ["people", "first_visitor_id"],
                                ["offers", "first_visitor_id"], ["events", "visitor_id"]]) {
    await run(`UPDATE v2_${table} SET is_synthetic = 1 WHERE ${column} = ?`, noisyVisit.visitor_id);
  }
  await run("UPDATE v2_question_exposures SET is_synthetic = 1 WHERE attempt_id = ?", noisyVisit.attempt_id);
  await run("UPDATE v2_email_jobs SET is_synthetic = 1 WHERE offer_id <> ?", liveOffer.offer_id);
  await run("INSERT INTO v2_policy_snapshots (policy_version, weights_json, created_at, is_synthetic) VALUES ('other', '{}', ?, 1)", clock - 30 * DAY);
  await plantOrder("synthetic_sale", liveOffer.offer_id, 1);
  await run(`INSERT INTO v2_email_jobs (id, idempotency_key, offer_id, person_id, job_type, status, created_at, is_synthetic)
             SELECT 'other_job', 'other_job', id, person_id, 'reminder_48h', 'sent', ?, 1 FROM v2_offers WHERE id = ?`, clock, liveOffer.offer_id);
  await run(`INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
             SELECT first_visitor_id, person_id, first_attempt_id, 'checkout_started', json_object('offer_id', id), ?, 1 FROM v2_offers WHERE id = ?`,
             clock, liveOffer.offer_id);
  await run(`INSERT INTO v2_question_exposures (attempt_id, step_index, question_key, state, answer_index, is_synthetic)
             VALUES (?, 1, 'other_scope', 'answered', 2, 1)`, liveVisit.attempt_id);
  assert.deepEqual(await snapshot("real"), beforeLive);
  assert.deepEqual(await refitFacts(), beforeFit);
  pass("synthetic offers, orders, mail, events and policy history leave live reports, visitors, exports, AI and refits unchanged");

  assert.equal((await remind(liveEmail, "main")).status, "preview");
  await run("DELETE FROM v2_email_jobs WHERE job_type = 'reminder_48h' AND is_synthetic = 0");
  await (await mf.getWorker("main")).scheduled();
  assert.deepEqual(await select("SELECT COUNT(*) AS n, status FROM v2_email_jobs WHERE job_type = 'reminder_48h' AND is_synthetic = 0"),
    { n: 1, status: "preview" });
  assert.equal((await select("SELECT status FROM v2_email_jobs WHERE id = 'other_job'")).status, "sent");
  pass("synthetic orders and reminder jobs cannot suppress either a named or scheduled live reminder");

  // Flip only one joined row at a time, keeping its real foreign keys in place.
  for (const [table, id] of [["people", beforeLive.person.person_id], ["visitors", liveVisit.visitor_id]]) {
    await run(`UPDATE v2_${table} SET is_synthetic = 1 WHERE id = ?`, id);
    const list = await team("POST", "/api/team/visitors", { scope: "real", q: liveEmail });
    assert.deepEqual([list.total, list.matches, (await download("real", "visitors", "json")).total], [0, [], 0]);
    await team("POST", "/api/team/visitor", { scope: "real", email: liveEmail }, { status: 404 });
    await run(`UPDATE v2_${table} SET is_synthetic = 0 WHERE id = ?`, id);
  }
  await readResult(liveVisit, "main");
  assert.ok((await xray(liveEmail)).ai_result);
  await run("UPDATE v2_ai_results SET is_synthetic = 1 WHERE attempt_id = ?", liveVisit.attempt_id);
  assert.equal((await xray(liveEmail)).ai_result, null);
  await run("UPDATE v2_ai_results SET is_synthetic = 0 WHERE attempt_id = ?", liveVisit.attempt_id);
  await run("UPDATE v2_quiz_attempts SET is_synthetic = 1 WHERE id = ?", liveVisit.attempt_id);
  const hiddenAttempt = await xray(liveEmail);
  assert.deepEqual([hiddenAttempt.answers, hiddenAttempt.ai_result, (await refit()).mature_observations], [{}, null, 0]);
  await run("UPDATE v2_quiz_attempts SET is_synthetic = 0 WHERE id = ?", liveVisit.attempt_id);
  pass("live visitor joins, saved briefs and refits exclude individually mis-scoped rows");

  // One young buyer, then 0, 19 and 20 mature offers with no eligible purchases.
  await run("UPDATE v2_offers SET issued_at = ? WHERE is_synthetic = 0", clock - 7 * DAY + 1);
  await run("DELETE FROM v2_orders");
  await plantOrder("young_purchase", liveOffer.offer_id, 0);
  const addMature = async (i) => {
    const at = clock - 7 * DAY;
    await scopeDb.batch([
      scopeDb.prepare("INSERT INTO v2_visitors (id, first_seen_at) VALUES (?, ?)").bind("v" + i, at),
      scopeDb.prepare("INSERT INTO v2_people (id, email_normalized, first_visitor_id, created_at) VALUES (?, ?, ?, ?)").bind("p" + i, i + "@rate.invalid", "v" + i, at),
      scopeDb.prepare(`INSERT INTO v2_quiz_attempts (id, visitor_id, person_id, started_at, completed_at, last_active_at, answers_json)
         SELECT ?, ?, ?, ?, ?, ?, answers_json FROM v2_quiz_attempts WHERE id = ?`).bind("a" + i, "v" + i, "p" + i, at, at, at, liveVisit.attempt_id),
      scopeDb.prepare(`INSERT INTO v2_offers (id, person_id, email_normalized, first_attempt_id, first_visitor_id, code,
         discount_cents, arm, policy_version, propensity_score, unsubscribe_token, issued_at)
         VALUES (?, ?, ?, ?, ?, ?, 300, 'random_holdout', 'v1', 1.0/3, ?, ?)`)
         .bind("o" + i, "p" + i, i + "@rate.invalid", "a" + i, "v" + i, "code" + i, "u" + i, at),
    ]);
  };
  for (const n of [0, 19, 20]) {
    if (n === 19) for (let i = 1; i <= 19; i++) await addMature(i);
    if (n === 20) await addMature(20);
    const rep = await report();
    const expected = n === 20 ? 0 : null;
    assert.deepEqual([rep.kpis.total_orders, rep.kpis.mature_offers, rep.kpis.orders_7d, rep.kpis.conv_rate_7d], [1, n, 0, expected]);
    assert.equal(rep.kpis.overall_conv_rate, n === 0 ? null : 1 / (n + 1));
    const paid = rep.funnel_dropoff.stages.find((row) => row.stage_key === "order_completed");
    assert.equal(paid.step_conversion_pct, null);
    if (!n) assert.equal(paid.pct_of_visits, null);
    // Every funnel percentage needs 20 people beneath it; the counts are always there.
    rep.funnel_dropoff.stages.forEach((row, i, rows) => {
      assert.equal(typeof row.count, "number");
      if (rows[0].count < 20) assert.equal(row.pct_of_visits, null, row.stage_key);
      if (i > 0 && rows[i - 1].count < 20) assert.equal(row.step_conversion_pct, null, row.stage_key);
    });
    const pricing = rep.bandit_comparison;
    assert.equal(pricing.random_holdout.conv_rate_7d, expected);
    assert.equal(pricing.price_tiers.find((t) => t.discount_cents === 300).deconfounded_conv_rate, expected);
    for (const segment of pricing.elasticity_segments) {
      assert.equal(segment.conv_300, segment.random_tier_offers[0] === 20 ? 0 : null);
      assert.equal(segment.conv_600, null);
    }
    const intent = (await download("real", "intent", "json")).intent_leaderboard;
    const [fields, ...cells] = (await download("real", "intent", "csv")).trim().split("\n").map((line) => line.split(","));
    assert.equal(intent.length, 40);
    for (const [i, row] of rep.intent_leaderboard.entries()) {
      const rate = row.mature_random_n === 20 ? 0 : null;
      assert.deepEqual([row.naive_rate, row.deconfounded_rate, row.lift_pp], [rate, rate, null]);
      assert.deepEqual(intent[i], { ...row, is_synthetic: false });
      for (const key of ["sample_n", "mature_random_n", "naive_rate", "deconfounded_rate", "lift_pp"]) {
        assert.equal(cells[i][fields.indexOf(key)], String(row[key] ?? ""), key);
      }
    }
    assert.equal(intent.filter((row) => row.mature_random_n === n).length, n ? 7 : 40);
  }
  await plantOrder("eligible_purchase", "o1", 0);
  assert.equal((await report()).kpis.conv_rate_7d, 1 / 20);
  pass("report and both exports keep counts at 0, 19 and 20 and exclude a buyer one millisecond short of seven days");

  await run("UPDATE v2_offers SET arm = 'bandit' WHERE id = 'o1'");
  const mixedArms = (await report()).intent_leaderboard.filter((row) => row.sample_n === 20);
  assert.equal(mixedArms.length, 7);
  for (const row of mixedArms) {
    assert.deepEqual([row.naive_rate, row.mature_random_n, row.deconfounded_rate], [1 / 20, 19, null]);
  }
  pass("20 mature offers can show the overall answer rate while 19 random offers still hide the adjusted rate");

  // Extra edge coverage on a clean isolated D1 without disturbing the fixed-clock dataset above.
  const stripeWhSecret = "whsec_extra_funnel_test_secret";
  const midUnsubWrapper = `import app from "./index.js";
export default { fetch(request, env, ctx) {
  const DB = {
    batch: (s) => env.DB.batch(s),
    prepare: (sql) => {
      const stmt = env.DB.prepare(sql);
      if (!sql.includes("INSERT OR IGNORE INTO v2_email_jobs")) return stmt;
      return {
        bind: (...args) => {
          const bound = stmt.bind(...args);
          return {
            run: async () => {
              const res = await bound.run();
              await env.DB.prepare("UPDATE v2_people SET reminder_opt_in = 0 WHERE email_normalized = 'midunsub@example.invalid'").run();
              return res;
            },
          };
        },
      };
    },
  };
  return app.fetch(request, { ...env, DB }, ctx);
} };`;
  const mfExtra = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    workers: [
      { ...worker("extraMain", { STRIPE_TEST_WEBHOOK_SECRET: stripeWhSecret }), d1Databases: { DB: "funnel-rules-extra" } },
      { ...worker("extraMailer", { MAIL_MODE: "resend", RESEND_API_KEY: "stub", MAIL_FROM: "noreply@orientsleep.com" }), d1Databases: { DB: "funnel-rules-extra" } },
      { ...worker("extraMailerRace", { MAIL_MODE: "resend", RESEND_API_KEY: "stub", MAIL_FROM: "noreply@orientsleep.com" }, [{ type: "ESModule", path: "midrace.js", contents: midUnsubWrapper }]), d1Databases: { DB: "funnel-rules-extra" } },
      { ...worker("extraBuiltin", { CHECKOUT_MODE: "test_builtin" }), d1Databases: { DB: "funnel-rules-extra" } },
      { ...worker("extraInviteEmpty", { SITE_ACCESS: "invite" }), d1Databases: { DB: "funnel-rules-extra" } },
      { ...worker("extraInvite", { SITE_ACCESS: "invite", INVITE: "invite-secret-99" }), d1Databases: { DB: "funnel-rules-extra" } },
    ],
  }));
  try {
    const extraDb = await mfExtra.getD1Database("DB", "extraMain");
    for (const file of readdirSync(workerDir + "migrations").sort()) {
      const sql = readFileSync(workerDir + "migrations/" + file, "utf8").replace(/^\s*--.*$/gm, "");
      for (const statement of sql.match(/\s*CREATE TRIGGER[\s\S]*?\bEND;|[^;]+;/gi) ?? []) {
        if (statement.trim()) await extraDb.prepare(statement).run();
      }
    }
    const callExtra = async (appName, method, path, body, { status = 200, headers = {} } = {}) => {
      const res = await (await mfExtra.getWorker(appName)).fetch(LOCAL + path, {
        method,
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      assert.equal(res.status, status, `${appName} ${method} ${path}: ${text.slice(0, 300)}`);
      return (res.headers.get("Content-Type") ?? "").includes("json") ? JSON.parse(text) : text;
    };
    const extraQuizClaim = async (email) => {
      const v = await callExtra("extraMain", "POST", "/api/visit/start", {});
      for (let step_index = 0; step_index < 7; step_index++) {
        await callExtra("extraMain", "POST", "/api/quiz/answer", { attempt_id: v.attempt_id, step_index, answer_index: 0 });
      }
      return callExtra("extraMain", "POST", "/api/offer/claim", { attempt_id: v.attempt_id, email, reminder_opt_in: true });
    };

    // 1) Pre-webhook /api/checkout/stripe-status paid fulfillment + webhook replay idempotency + amount/currency mismatch.
    const pollOffer = await extraQuizClaim("paidpoll@example.invalid");
    const mismatchSession = "cs_test_" + "b".repeat(12);
    outbound = () => Response.json({
      id: mismatchSession, livemode: false, payment_status: "paid", status: "complete",
      amount_total: 100, currency: "usd",
      metadata: { offer_id: pollOffer.offer_id, attempt_id: pollOffer.attempt_id },
    });
    assert.equal((await callExtra("extraMain", "GET", "/api/checkout/stripe-status?session_id=" + mismatchSession, undefined, { status: 400 })).code, "amount_mismatch");
    outbound = () => Response.json({
      id: mismatchSession, livemode: false, payment_status: "paid", status: "complete",
      amount_total: pollOffer.final_price_cents, currency: "eur",
      metadata: { offer_id: pollOffer.offer_id, attempt_id: pollOffer.attempt_id },
    });
    assert.equal((await callExtra("extraMain", "GET", "/api/checkout/stripe-status?session_id=" + mismatchSession, undefined, { status: 400 })).code, "currency_mismatch");

    const paidSession = "cs_test_" + "c".repeat(12);
    outbound = () => Response.json({
      id: paidSession, livemode: false, payment_status: "paid", status: "complete",
      amount_total: pollOffer.final_price_cents, currency: "usd",
      metadata: { offer_id: pollOffer.offer_id, attempt_id: pollOffer.attempt_id },
    });
    const polled = await callExtra("extraMain", "GET", "/api/checkout/stripe-status?session_id=" + paidSession);
    assert.equal(polled.status, "paid");
    assert.equal(polled.receipt.created, true);
    assert.equal(polled.receipt.payment_mode, "stripe_test");
    const webhookBody = JSON.stringify({
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          id: paidSession,
          livemode: false,
          payment_status: "paid",
          amount_total: pollOffer.final_price_cents,
          currency: "usd",
          metadata: { offer_id: pollOffer.offer_id, attempt_id: pollOffer.attempt_id },
        },
      },
    });
    const whTs = Math.floor(Date.now() / 1000);
    const whSig = createHmac("sha256", stripeWhSecret).update(`${whTs}.${webhookBody}`).digest("hex");
    const replay = await callExtra("extraMain", "POST", "/api/stripe/webhook", webhookBody, {
      headers: { "stripe-signature": `t=${whTs},v1=${whSig}` },
    });
    assert.deepEqual([replay.created, replay.order_id], [false, polled.receipt.order_id]);
    const stripeOrders = await extraDb.prepare("SELECT id, payment_ref FROM v2_orders WHERE offer_id = ?").bind(pollOffer.offer_id).all();
    assert.equal(stripeOrders.results.length, 1);
    assert.equal(stripeOrders.results[0].payment_ref, paidSession);

    // 2) CHECKOUT_MODE="test_builtin": 0002 decline keeps code valid; 4242 approves; second try 409.
    const builtinOffer = await extraQuizClaim("builtin@example.invalid");
    const declined = await callExtra("extraBuiltin", "POST", "/api/checkout/complete", {
      code: builtinOffer.code, test_card_last4: "0002",
    });
    assert.deepEqual([declined.ok, declined.status, declined.code_still_valid], [false, "declined", true]);
    const approved = await callExtra("extraBuiltin", "POST", "/api/checkout/complete", {
      code: builtinOffer.code, test_card_last4: "4242",
    });
    assert.deepEqual([approved.ok, approved.status, approved.redeemed], [true, "succeeded", true]);
    assert.equal((await callExtra("extraBuiltin", "POST", "/api/checkout/complete", {
      code: builtinOffer.code, test_card_last4: "4242",
    }, { status: 409 })).code, "conflict");
    pass("pre-webhook stripe-status paid fulfillment and test_builtin decline/approve/burn work end-to-end");

    // 3) SITE_ACCESS=invite gate (503 unconfigured / 403 blocked / 303 Set-Cookie / webhookOrPublic exempt).
    assert.equal((await callExtra("extraInviteEmpty", "GET", "/api/config", undefined, { status: 503 })).code, "invite_unconfigured");
    await callExtra("extraInvite", "GET", "/", undefined, { status: 403 });
    await callExtra("extraInvite", "GET", "/api/config", undefined, { status: 403 });
    await callExtra("extraInvite", "GET", "/visit/wrong-token", undefined, { status: 403 });
    const headVisit = await (await mfExtra.getWorker("extraInvite")).fetch(LOCAL + "/visit/invite-secret-99", {
      method: "HEAD",
      redirect: "manual",
    });
    assert.equal(headVisit.status, 405);
    assert.match(headVisit.headers.get("Allow") || "", /\bGET\b/);
    assert.equal(headVisit.headers.get("Set-Cookie"), null);
    const inviteRes = await (await mfExtra.getWorker("extraInvite")).fetch(LOCAL + "/visit/invite-secret-99?view=team", {
      redirect: "manual",
    });
    assert.equal(inviteRes.status, 303);
    assert.equal(inviteRes.headers.get("Location"), "/team");
    const setCookie = inviteRes.headers.get("Set-Cookie") || "";
    assert.match(setCookie, /__Host-orient=invite-secret-99/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    await callExtra("extraInvite", "GET", "/api/config", undefined, {
      headers: { Cookie: "__Host-orient=invite-secret-99" },
    });
    assert.equal((await callExtra("extraInvite", "GET", "/api/health")).ok, true);
    await callExtra("extraInvite", "GET", "/api/stripe/webhook", undefined, { status: 405 });
    await callExtra("extraInvite", "POST", "/api/webhooks/resend", "{}", { status: 401 });
    assert.equal((await callExtra("extraInvite", "GET", "/api/unsubscribe/" + pollOffer.unsubscribe_token)).unsubscribed, false);
    pass("SITE_ACCESS=invite blocks un-cookied traffic, refuses HEAD /visit (405), issues __Host-orient on GET, and keeps webhooks/unsubscribe reachable");

    // 3b) Sec-Fetch-Site: cross-site (403), form Content-Type (415), HEAD empty bodies, and Stripe webhook health telemetry.
    assert.equal((await callExtra("extraMain", "POST", "/api/event", {
      visitor_id: null, attempt_id: null, event_type: "preview_pattern_tapped",
    }, { status: 403, headers: { "Sec-Fetch-Site": "cross-site" } })).code, "origin_forbidden");
    assert.equal((await callExtra("extraMain", "POST", "/api/event", "event_type=preview_pattern_tapped", {
      status: 415, headers: { "Content-Type": "application/x-www-form-urlencoded" },
    })).code, "unsupported_media_type");
    for (const headPath of ["/api/health", "/api/config", "/api/quiz/schema"]) {
      const hRes = await (await mfExtra.getWorker("extraMain")).fetch(LOCAL + headPath, { method: "HEAD" });
      assert.equal(hRes.status, 200, `HEAD ${headPath}`);
      assert.equal(await hRes.text(), "", `HEAD ${headPath} must have empty body`);
    }
    const whHealthOffer = await extraQuizClaim("whhealth@example.invalid");
    const badWhBody = JSON.stringify({
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          id: "cs_test_" + "d".repeat(12),
          livemode: false,
          payment_status: "paid",
          amount_total: 100,
          currency: "usd",
          metadata: { offer_id: whHealthOffer.offer_id, attempt_id: whHealthOffer.attempt_id },
        },
      },
    });
    const badWhTs = Math.floor(Date.now() / 1000);
    const badWhSig = createHmac("sha256", stripeWhSecret).update(`${badWhTs}.${badWhBody}`).digest("hex");
    assert.equal((await callExtra("extraMain", "POST", "/api/stripe/webhook", badWhBody, {
      status: 400, headers: { "stripe-signature": `t=${badWhTs},v1=${badWhSig}` },
    })).code, "amount_mismatch");
    const whHealthRow = await extraDb.prepare("SELECT count FROM stripe_webhook_health WHERE outcome = 'amount_mismatch'").first();
    assert.equal(whHealthRow?.count, 1);
    pass("Sec-Fetch-Site (403), form Content-Type (415), HEAD null bodies, and Stripe webhook amount_mismatch health tracking verified");

    // 4) Stale 'queued' reminder reclaim, mid-flight stillEligible suppress, in-flight send suppression preserving provider_message_id, email.clicked & email.complained.
    const reclaimOffer = await extraQuizClaim("reclaim@example.invalid");
    const staleCreatedAt = Date.now() - 400_000;
    await extraDb.prepare(
      `INSERT INTO v2_email_jobs (id, idempotency_key, offer_id, person_id, job_type, status, attempts, created_at, is_synthetic)
       SELECT 'emj_stale_1', 'rem:' || id, id, person_id, 'reminder_48h', 'queued', 1, ?, 0 FROM v2_offers WHERE id = ?`
    ).bind(staleCreatedAt, reclaimOffer.offer_id).run();
    outbound = () => Response.json({ id: "re_stub_reclaim" });
    const reclaimed = await callExtra("extraMailer", "POST", "/api/team/trigger-reminder", { email: "reclaim@example.invalid" }, { headers: TEAM });
    assert.deepEqual([reclaimed.status, reclaimed.sent], ["sent", 1]);
    const reclaimJob = await extraDb.prepare("SELECT status, attempts FROM v2_email_jobs WHERE id = 'emj_stale_1'").first();
    assert.deepEqual([reclaimJob.status, reclaimJob.attempts], ["sent", 2]);

    const svixHeaders = (id, raw) => {
      const stamp = String(Math.floor(Date.now() / 1000));
      const sig = createHmac("sha256", SVIX_KEY).update(`${id}.${stamp}.${raw}`).digest("base64");
      return { "svix-id": id, "svix-timestamp": stamp, "svix-signature": `v1,${sig}` };
    };
    const clickRaw = JSON.stringify({ type: "email.clicked", data: { email_id: "re_stub_reclaim" } });
    const clickRes = await callExtra("extraMain", "POST", "/api/webhooks/resend", clickRaw, { headers: svixHeaders("msg_click_1", clickRaw) });
    assert.equal(clickRes.recorded_event, "email_clicked");
    assert.ok((await extraDb.prepare("SELECT clicked_at FROM v2_email_jobs WHERE id = 'emj_stale_1'").first()).clicked_at !== null);

    const compRaw = JSON.stringify({ type: "email.complained", data: { email_id: "re_stub_reclaim" } });
    const compRes = await callExtra("extraMain", "POST", "/api/webhooks/resend", compRaw, { headers: svixHeaders("msg_comp_1", compRaw) });
    assert.equal(compRes.recorded_event, "email_complained");
    const compJob = await extraDb.prepare("SELECT status, last_error FROM v2_email_jobs WHERE id = 'emj_stale_1'").first();
    assert.deepEqual([compJob.status, compJob.last_error], ["failed", "email.complained"]);
    const compRem = await callExtra("extraMailer", "POST", "/api/team/trigger-reminder", { email: "reclaim@example.invalid" }, { headers: TEAM });
    assert.deepEqual([compRem.status, compRem.reason], ["skipped", "not_eligible"]);

    const midOffer = await extraQuizClaim("midunsub@example.invalid");
    outbound = () => assert.fail("mid-flight unsubscribed lead must not reach Resend");
    const midRes = await callExtra("extraMailerRace", "POST", "/api/team/trigger-reminder", { email: "midunsub@example.invalid" }, { headers: TEAM });
    assert.deepEqual([midRes.status, midRes.reason], ["skipped", "not_eligible"]);
    const midJob = await extraDb.prepare("SELECT status FROM v2_email_jobs WHERE offer_id = ? AND job_type = 'reminder_48h'").bind(midOffer.offer_id).first();
    assert.equal(midJob.status, "suppressed");

    const sentSuppOffer = await extraQuizClaim("sentsuppress@example.invalid");
    outbound = async () => {
      await callExtra("extraMain", "POST", "/api/unsubscribe/" + sentSuppOffer.unsubscribe_token);
      return Response.json({ id: "re_stub_midsuppress" });
    };
    await callExtra("extraMailer", "POST", "/api/team/trigger-reminder", { email: "sentsuppress@example.invalid" }, { headers: TEAM });
    const sentSuppJob = await extraDb.prepare(
      "SELECT status, provider_message_id, sent_at FROM v2_email_jobs WHERE offer_id = ? AND job_type = 'reminder_48h'"
    ).bind(sentSuppOffer.offer_id).first();
    assert.equal(sentSuppJob.status, "suppressed");
    assert.equal(sentSuppJob.provider_message_id, "re_stub_midsuppress");
    assert.ok(sentSuppJob.sent_at !== null);
    pass("stale queued reminder reclaim, mid-flight suppression (before & during Resend send), email.clicked and email.complained behave correctly");
  } finally {
    await mfExtra.dispose();
  }

  console.log(`ALL ${passed} FUNNEL RULE CHECKS PASSED`);
} finally {
  await mf.dispose();
}
