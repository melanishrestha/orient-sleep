// Local acceptance site. Run from the repo root with node infra/fixture_server.mjs.
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "8990" },
  seed: { type: "string", default: "empty" },
  "claude-stub": { type: "boolean" },
} });
const seeds = ["empty", "landing-100-10-5", "sparse", "srm-fail", "sim-21", "two-offers"];
const { seed } = values;
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port < 1 || port > 65535 ||
    (port >= 8971 && port <= 8977) || [8787, 8892, 8893].includes(port)) {
  throw new Error("Invalid or reserved fixture port: " + values.port);
}
if (!seeds.includes(seed)) throw new Error("Choose --seed from " + seeds.join(", "));

const origin = new URL("http://127.0.0.1:" + port).origin;
const teamKey = "fixture-team-key";
const webhookSecret = "whsec_fixture_only";
const dir = fileURLToPath(new URL("../apps/worker/", import.meta.url));
const require = createRequire(dir + "package.json");
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { unstable_readConfig } = require("wrangler");
const config = unstable_readConfig({ config: dir + "wrangler.jsonc" });
const directory = resolve(dir, config.assets.directory);
if (!existsSync(resolve(directory, "index.html"))) {
  throw new Error("Missing apps/web/dist. Run npm --prefix apps/web run build");
}
let commit = "unavailable";
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
} catch { /* A source archive may have no Git metadata. */ }

const sessions = new Map();
const payPath = "/__fixture/stripe/pay";
function createSession(form) {
  const id = "cs_test_" + randomBytes(16).toString("hex");
  const session = {
    id, livemode: false, status: "open", payment_status: "unpaid",
    url: origin + payPath + "?session=" + id,
    amount_total: Number(form.get("line_items[0][price_data][unit_amount]")),
    currency: form.get("line_items[0][price_data][currency]"),
    metadata: { offer_id: form.get("metadata[offer_id]"), attempt_id: form.get("metadata[attempt_id]") },
    success_url: form.get("success_url").replace("{CHECKOUT_SESSION_ID}", id),
    cancel_url: form.get("cancel_url"),
  };
  if ([session.success_url, session.cancel_url].some(url => new URL(url).origin !== origin)) {
    throw new Error("Refusing non-fixture checkout redirect");
  }
  sessions.set(id, session);
  return Response.json(session);
}

function claudeReply({ model, messages }) {
  const prompt = messages[0].content;
  let data;
  if (prompt.startsWith("{")) {
    // The verdict writer supplies approved sentences and checks every returned id.
    const { headline, items, next } = JSON.parse(prompt);
    const lines = rows => Object.fromEntries(rows.map(row => [row.id, row.says]));
    data = { headline, items: lines(items), next: lines(next) };
  } else if (prompt.includes("funnel snapshot:")) {
    const snapshot = JSON.parse(prompt.slice(prompt.indexOf("{")));
    data = {
      headline: "Follow the path from visits to orders",
      bullets: [snapshot.visits + " visits", snapshot.offers + " offers", snapshot.orders + " orders"],
      next_action: "Review the steps where visitors left.",
    };
  } else {
    data = {
      headline: "A closer look at overnight warmth",
      pattern_summary: "A simple sleep diary can help you spot patterns in restless nights.",
      physiology_insight: "Body temperature usually dips overnight.",
      patch_value: "A $25 one-night test would show temperature patterns near wake-ups.",
      tonight_experiment: "Fold the duvet to your waist before lights out.",
      advisor_question: "When does my temperature start climbing?",
      curve_profile: "heat_spike",
    };
  }
  return Response.json({ id: "msg_fixture", model, role: "assistant", type: "message",
    content: [{ type: "text", text: JSON.stringify(data) }], stop_reason: "end_turn" });
}

async function outboundService(request) {
  const { origin: host, pathname } = new URL(request.url);
  const route = request.method + " " + host + pathname;
  console.log("[outbound]", route);
  if (route === "POST https://api.stripe.com/v1/checkout/sessions") {
    return createSession(new URLSearchParams(await request.text()));
  }
  if (host === "https://api.stripe.com" && request.method === "GET" && pathname.startsWith("/v1/checkout/sessions/")) {
    const session = sessions.get(pathname.split("/").at(-1));
    return session ? Response.json(session) : new Response(null, { status: 404 });
  }
  if (route === "POST https://api.resend.com/emails") return Response.json({ id: "re_fixture" });
  if (route === "POST https://api.anthropic.com/v1/messages") return claudeReply(await request.json());
  console.error("[blocked]", route);
  return new Response("No local stub for this request", { status: 502 });
}

const bundle = require("esbuild").buildSync({
  entryPoints: [dir + "src/index.ts"], bundle: true, write: false, format: "esm", target: "es2022",
  external: ["*.wasm", "cloudflare:*", "node:*"],
}).outputFiles[0].text;

// The fixture service lives in Node. Miniflare serves the site, including the real
// Worker's SPA fallback. Remove external font preconnects and CSS from local HTML.
const siteEntry = `import app from "./index.js";
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.origin !== env.PUBLIC_ORIGIN) return new Response("Use " + env.PUBLIC_ORIGIN, { status: 400 });
  if (url.pathname.startsWith("/__fixture/")) return env.FIXTURE.fetch(request);
  const ready = await env.FIXTURE.fetch(new URL("/__fixture/ready", url));
  if (!ready.ok) return ready;
  const response = await app.fetch(request, env, ctx);
  if (!response.headers.get("Content-Type")?.includes("text/html")) return response;
  return new HTMLRewriter().on('link[href^="https://"]', { element(el) { el.remove(); } }).transform(response);
} };`;

// Only the private, serial seed client can supply the first randomSeedPair of
// a claim. WASM still chooses the arm, discount and propensity. Codes and IDs
// keep their normal randomness. Browser requests use a separate isolate.
const seedEntry = `import app from "./index.js";
export default { async fetch(request, env, ctx) {
  const draw = request.headers.get("X-Fixture-Draw");
  if (draw === null) return app.fetch(request, env, ctx);
  const original = crypto.getRandomValues;
  crypto.getRandomValues = function(buf) {
    if (buf instanceof Uint32Array && buf.length === 2) {
      crypto.getRandomValues = original;
      buf.set([Number(draw), 0]);
      return buf;
    }
    return original.call(crypto, buf);
  };
  try { return await app.fetch(request, env, ctx); }
  finally { crypto.getRandomValues = original; }
} };`;

function worker(name, entry) {
  return {
    name, compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    modules: [
      { type: "ESModule", path: "entry.js", contents: entry },
      { type: "ESModule", path: "index.js", contents: bundle },
      { type: "CompiledWasm", path: "orion_wasm.wasm", contents: readFileSync(dir + "src/orion_wasm.wasm") },
    ],
    bindings: {
      SITE_ACCESS: "public", PUBLIC_ORIGIN: origin, TEAM_KEY: teamKey, MAIL_MODE: "preview",
      CHECKOUT_MODE: "stripe-test", STRIPE_TEST_SECRET_KEY: "sk_test_fixture",
      STRIPE_TEST_WEBHOOK_SECRET: webhookSecret,
      RESULT_WRITER: values["claude-stub"] ? "claude" : "rules_fallback", ANTHROPIC_API_KEY: "stub",
    },
    d1Databases: { DB: "acceptance" }, outboundService,
  };
}

const mf = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1", port, cf: false, logRequests: false,
  workers: [{
    ...worker("site", siteEntry),
    assets: {
      directory, binding: config.assets.binding, run_worker_first: config.assets.run_worker_first,
      routerConfig: { has_user_worker: true }, assetConfig: { not_found_handling: config.assets.not_found_handling },
    },
    ratelimits: Object.fromEntries(config.ratelimits.map(({ name, ...limit }) => [name, limit])),
    serviceBindings: { FIXTURE: fixture },
  }, worker("seed", seedEntry)],
}));

let db, client, tables;
let busy = true;
async function post(path, body = {}, headers = {}) {
  const response = await client.fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (!response.ok) {
    const error = new Error(path + " " + response.status + " " + (await response.text()).slice(0, 300));
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function pay(session) {
  const paid = { ...session, status: "complete", payment_status: "paid" };
  const raw = JSON.stringify({ type: "checkout.session.completed", livemode: false, data: { object: paid } });
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", webhookSecret).update(t + "." + raw).digest("hex");
  const result = await post("/api/stripe/webhook", raw, { "Stripe-Signature": "t=" + t + ",v1=" + signature });
  if (!result.order_id) throw new Error("Webhook did not return an order");
  sessions.set(session.id, paid);
}

async function fixture(request) {
  const url = new URL(request.url);
  if (busy) return new Response("Seeding", { status: 503 });
  if (url.pathname === "/__fixture/ready") return new Response(null, { status: 204 });
  if (url.pathname === "/__fixture/reset" && request.method === "POST") {
    busy = true;
    try { await reset(); }
    finally { busy = false; }
  } else if (url.pathname === payPath) {
    const session = sessions.get(url.searchParams.get("session"));
    if (!session) return new Response("Unknown test session", { status: 404 });
    if (request.method === "GET") {
      return new Response(`<!doctype html><title>Local test checkout</title>
        <h1>Test checkout</h1><p>$${(session.amount_total / 100).toFixed(2)} USD. No charge, nothing ships.</p>
        <form method="post"><button>Pay (test)</button>
        <button name="cancel" value="1">Cancel</button></form>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (new URLSearchParams(await request.text()).has("cancel")) return Response.redirect(session.cancel_url, 303);
    await pay(session);
    return Response.redirect(session.success_url, 303);
  } else if (url.pathname !== "/__fixture/state" || request.method !== "GET") {
    return new Response("Unknown fixture route", { status: 404 });
  }
  const counts = await db.batch(tables.map(name => db.prepare("SELECT COUNT(*) AS n FROM " + name)));
  return Response.json({ seed, tables: Object.fromEntries(tables.map((name, i) => [name, counts[i].results[0].n])) },
    { headers: { "Cache-Control": "no-store" } });
}

async function quiz(i, finish = true) {
  const { attempt_id } = await post("/api/visit/start");
  if (finish) {
    for (let step_index = 0; step_index < 7; step_index++) {
      await post("/api/quiz/answer", { attempt_id, step_index, answer_index: (i >> (step_index % 4)) % 4 });
    }
  }
  return attempt_id;
}

async function claim(i, draw) {
  const attempt_id = await quiz(i);
  await post("/api/quiz/result", { attempt_id });
  const offer = await post("/api/offer/claim", { attempt_id, email: "fixture" + i + "@example.invalid" },
    draw === undefined ? {} : { "X-Fixture-Draw": String(draw) });
  return { ...offer, attempt_id };
}

async function matureOffers() {
  // Known RNG inputs for the committed WASM. Verify what each claim actually returned.
  const groups = seed === "sparse" ? [[19, 2, 300], [20, 3, 600]]
    : [[60, 2, 300], [20, 3, 600], [20, 29, 1000], [233, 0, null]];
  let i = 0;
  for (const [count, draw, cents] of groups) {
    for (let j = 0; j < count; j++) {
      const offer = await claim(i++, draw);
      if (cents === null ? offer.arm !== "bandit" :
          offer.arm !== "random_holdout" || offer.discount_cents !== cents || offer.propensity_score !== 1 / 3) {
        throw new Error("Unexpected WASM assignment for fixture draw " + draw);
      }
      if (j % (cents === 1000 ? 2 : 10) === 0) {
        const checkout = await post("/api/checkout/stripe-session", { code: offer.code });
        await pay(sessions.get(checkout.session_id));
      }
    }
  }
  // Move the entire visit together so orders remain inside their seven-day window.
  const updates = [];
  for (const table of tables) {
    const { results } = await db.prepare("PRAGMA table_info(" + table + ")").all();
    const dates = results.map(r => r.name).filter(name => name.endsWith("_at"));
    if (dates.length) updates.push(db.prepare("UPDATE " + table + " SET " +
      dates.map(name => name + " = " + name + " - " + 8 * 86400000).join(", ")));
  }
  await db.batch(updates);
}

async function reset() {
  // A transient local D1 failure can interrupt a long seed. Restart it once
  // from empty tables instead of replaying a possibly committed API write.
  for (let attempt = 0; ; attempt++) {
    sessions.clear();
    await db.batch(tables.map(name => db.prepare("DELETE FROM " + name)));
    try {
      return await populate();
    } catch (error) {
      if (attempt || error.status !== 500) throw error;
      console.warn("Restarting seed after", error.message);
    }
  }
}

async function populate() {
  if (seed === "landing-100-10-5") {
    for (let i = 0; i < 100; i++) {
      const view = await post("/api/landing", { utm_source: "direct" });
      if (!view.recorded) throw new Error("Landing view was not recorded");
    }
    for (let i = 0; i < 10; i++) await quiz(i, i < 5);
  } else if (seed === "sim-21") {
    for (let i = 1; i <= 21; i++) {
      const { simulation } = await post("/api/team/simulate-step", {}, { "X-Team-Key": teamKey });
      if (simulation.batches !== i) throw new Error("Unexpected simulation batch " + simulation.batches);
    }
  } else if (seed === "two-offers") {
    for (let i = 0; i < 2; i++) {
      const offer = await claim(i);
      const query = new URLSearchParams({ code: offer.code, attempt: offer.attempt_id });
      console.log(offer.email, origin + "/offer?" + query, offer.code);
    }
  } else if (seed === "sparse" || seed === "srm-fail") {
    await matureOffers();
  }
}

try {
  db = await mf.getD1Database("DB", "site");
  client = await mf.getWorker("seed");
  for (const file of readdirSync(dir + "migrations").sort()) {
    const sql = readFileSync(dir + "migrations/" + file, "utf8").replace(/^\s*--.*$/gm, "");
    for (const statement of sql.match(/\s*CREATE TRIGGER[\s\S]*?\bEND;|[^;]+;/gi) ?? []) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
  // Migrations create parents before children. Delete in reverse order on reset.
  tables = (await db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND (name GLOB 'v2_*' OR name = 'stripe_webhook_health') ORDER BY rowid DESC`).all()).results.map(row => row.name);
  await reset();
  busy = false;
  console.log(`Ready at ${origin} | TEAM_KEY=${teamKey} | seed=${seed} | commit=${commit}`);
  console.log("Isolated test data only. No email, external checkout or live services.");
  await new Promise(done => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
} finally {
  await mf.dispose();
}
