// Run after building apps/web. Only the fixture supplies data, mail and checkout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const chrome = process.env.CHROME_PATH || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(path => existsSync(path));
assert.ok(chrome, "Set CHROME_PATH to run browser acceptance");
const teamKey = "fixture-team-key";
const children = new Set();
let interrupted = false;
function start(file, args, stdio) {
  const child = spawn(file, args, { stdio });
  children.add(child);
  child.once("close", () => children.delete(child));
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  const closed = once(child, "close");
  child.kill();
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await closed; } finally { clearTimeout(force); }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    interrupted = true;
    for (const child of children) child.kill();
  });
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return [8787, 8892, 8893].includes(port) || (port >= 8971 && port <= 8990) ? freePort() : port;
}

let origin;
async function fixture(seed, run) {
  assert.ok(!interrupted, "Interrupted");
  const port = await freePort();
  origin = "http://127.0.0.1:" + port;
  const file = fileURLToPath(new URL("fixture_server.mjs", import.meta.url));
  const child = start(process.execPath, [file, "--seed", seed, "--port", String(port)], ["ignore", "pipe", "inherit"]);
  let log = "", timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(seed + " fixture timed out: " + log)), 600000);
      child.once("error", reject);
      child.once("exit", code => reject(new Error(seed + " fixture exited " + code + ": " + log)));
      child.stdout.setEncoding("utf8").on("data", chunk => {
        log += chunk;
        if (log.includes("Ready at " + origin + " ")) resolve();
      });
    });
    clearTimeout(timer);
    if (!cdp) cdp = await devTools(launch());
    await run(() => log);
  } catch (error) {
    process.exitCode = 1;
    console.error("FAIL", seed, error.message);
    if (interrupted) throw error;
  } finally {
    clearTimeout(timer);
    await stop(child);
  }
}

async function api(path, data) {
  const response = await fetch(origin + path, {
    method: data ? "POST" : "GET", body: JSON.stringify(data), signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "X-Team-Key": teamKey },
  });
  assert.ok(response.ok, path + " " + response.status);
  return response.json();
}

// Chrome's debugging pipe carries NUL-delimited CDP messages on file descriptors 3 and 4.
async function devTools(browser) {
  const pending = new Map();
  let id = 0, buffer = "", sessionId;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => {
      pending.delete(request);
      reject(new Error(method + " timed out"));
    }, 30000);
    pending.set(request, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(method + ": " + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({ id: request, method, params, sessionId }) + "\0");
  });
  browser.stdio[4].setEncoding("utf8").on("data", chunk => {
    const parts = (buffer + chunk).split("\0");
    buffer = parts.pop();
    for (const part of parts) {
      const message = JSON.parse(part);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      if (message.method === "Fetch.requestPaused") {
        const { requestId, request } = message.params;
        const fail = request.url.endsWith("/quiz/answer");
        (fail ? failedAnswers : claims).push(JSON.parse(request.postData));
        const action = fail ? send("Fetch.failRequest", { requestId, errorReason: "Failed" })
          : send("Fetch.continueRequest", { requestId });
        action.catch(error => { console.error(error); process.exitCode = 1; });
      }
    }
  });
  const { targetInfos } = await send("Target.getTargets");
  const { targetId } = targetInfos.find(t => t.type === "page");
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  return send;
}

let cdp;
async function evaluate(fn, ...args) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
    expression: `(() => {
      const $ = selector => document.querySelector(selector);
      const visible = el => el?.checkVisibility({opacityProperty: true, visibilityProperty: true}) && el.getClientRects().length;
      const text = selector => visible($(selector)) ? $(selector).innerText.trim() : "";
      return (${fn})(...${JSON.stringify(args)});
    })()`,
    returnByValue: true, awaitPromise: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
async function wait(fn, ...args) {
  const deadline = Date.now() + 30000;
  do {
    try {
      const value = await evaluate(fn, ...args);
      if (value) return value;
    } catch (error) {
      if (!/context was destroyed|Cannot find context/i.test(error.message)) throw error;
    }
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`Waiting for ${fn} ${args}: ${await evaluate(() => text("body").slice(0, 400))}`);
}
async function go(path) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin);
  const { errorText } = await cdp("Page.navigate", { url: url.href });
  assert.ifError(errorText);
  await wait(href => location.href === href && document.readyState === "complete", url.href);
}
const read = selector => wait(s => text(s), selector);
const click = selector => wait(s => {
  const el = $(s);
  if (!visible(el) || el.disabled || el.ariaDisabled === "true") return false;
  el.click();
  return true;
}, selector);
async function fill(selector, value) {
  await wait(s => visible($(s)), selector);
  await evaluate(s => $(s).focus(), selector);
  await cdp("Input.insertText", { text: value });
}
const stored = () => evaluate(() => Object.fromEntries(Object.entries(sessionStorage)
  .filter(([key]) => key.startsWith("orient_sleep_") && !key.endsWith("schema_cache"))
  .map(([key, value]) => [key.slice("orient_sleep_".length), value])));
const dollars = cents => "$" + (cents / 100).toFixed(2);

async function profile(result, schema) {
  const { answers, brief, branch_key } = result;
  const night = schema.night_profiles[answers[0]][answers[1]];
  assert.equal(await read(".rp-title"), brief.headline);
  assert.equal(await read(".rp-sig-val > span:first-child"), night.match_pct[answers[2]][answers[3]] + "%");
  assert.equal(await read(".rp-sig:nth-child(2) .rp-sig-val"), night.window_label);
  const session = await stored();
  assert.deepEqual(JSON.parse(session.answers), answers);
  assert.deepEqual(JSON.parse(session.brief), brief);
  assert.equal(session.branch_key, branch_key);
  assert.equal(session.pending_answers, undefined);
}

async function switchOffers(log) {
  const schema = await api("/api/quiz/schema");
  // Draws can coincide. Prefer visibly different prices without making equal draws a product failure.
  let offers;
  for (let draw = 0; draw < 4; draw++) {
    if (draw) await api("/__fixture/reset", {});
    const links = log().match(/http:\/\/127\.0\.0\.1:\d+\/offer\?\S+/g).slice(-2);
    assert.equal(links.length, 2);
    offers = [];
    for (const href of links) {
      const query = new URL(href).searchParams;
      const attempt_id = query.get("attempt");
      const code = query.get("code");
      const offer = await api("/api/checkout/apply", { attempt_id, code, resume: true });
      assert.equal(offer.attempt_id, attempt_id);
      offers.push({ href, offer });
    }
    if (offers[0].offer.discount_cents !== offers[1].offer.discount_cents) break;
  }
  for (const entry of offers) {
    entry.result = await api("/api/quiz/result", { attempt_id: entry.offer.attempt_id });
  }
  assert.notEqual(offers[0].result.brief.headline, offers[1].result.brief.headline);
  let entry;
  for (const i of [0, 1, 0]) {
    const { href, offer, result } = offers[i];
    const other = offers[1 - i];
    if (i === 0 && entry) await cdp("Page.navigateToHistoryEntry", { entryId: entry.id });
    else await go(href);
    await wait(url => location.href === url && text(".os-code-value"), href);
    if (!entry) {
      const { currentIndex, entries } = await cdp("Page.getNavigationHistory");
      entry = entries[currentIndex];
    }
    assert.equal(await read(".os-code-value"), offer.code);
    assert.equal(await read(".os-price-row:first-child .mono"), dollars(offer.list_price_cents));
    assert.equal(await read(".os-price-row-total .mono"), dollars(offer.final_price_cents));
    assert.equal(await read(".os-price-row-discount .mono"), "-" + dollars(offer.discount_cents));
    for (const stage of ["code", "profile", "answers"]) {
      if (stage === "profile") {
        await click('a[href="/result"]');
        await profile(result, schema);
      } else if (stage === "answers") {
        // The two seeds differ on Q1. Review shows that saved choice in a locked quiz.
        await go("/quiz?review=1");
        const selected = await read('[role="radio"][aria-checked="true"][aria-disabled="true"] .os-option-label');
        assert.equal(selected, schema.q1.options.find(option => option.index === result.answers[0]).label);
      }
      const session = await stored();
      assert.equal(session.attempt_id, offer.attempt_id);
      const saved = JSON.parse(session.offer);
      for (const key of ["code", "offer_id", "list_price_cents", "discount_cents", "final_price_cents"]) {
        assert.equal(saved[key], offer[key], key);
      }
      assert.equal(session.pending_answers, undefined);
      if (session.branch_key) assert.equal(session.branch_key, result.branch_key);
      if (session.answers) assert.deepEqual(JSON.parse(session.answers), result.answers);
      if (session.brief) assert.deepEqual(JSON.parse(session.brief), result.brief);
      const content = (await read("body")) + JSON.stringify(session);
      for (const stale of [other.offer.code, other.offer.attempt_id, other.offer.offer_id, other.result.brief.headline]) {
        assert.ok(!content.includes(stale), "Stale offer data: " + stale);
      }
    }
  }
  return offers.map(({ result, offer }) => [result.brief.headline, dollars(offer.final_price_cents),
    dollars(offer.discount_cents) + " off"].join(", ")).join(" / ");
}

async function checkMobile(label, route) {
  if (route) {
    await go(route);
    await wait(() => text("main") || text(".ci-main"));
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  try {
    const dims = await evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    assert.ok(
      dims.scrollWidth <= dims.innerWidth + 1,
      `${label} overflowed 390px viewport: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`
    );
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
}

const failedAnswers = [], claims = [];
async function answer(step, option) {
  await wait(n => visible($(`[aria-label="Question ${n} of 7"]`)) && visible($('[role="radio"]')), step);
  await click(`[role="radio"]:nth-child(${option + 1})`);
}
async function editAnswers() {
  await go("/quiz");
  await wait(() => visible($('[aria-label="Question 1 of 7"]')) && visible($('[role="radio"]')));
  await checkMobile("quiz-active");
  for (let step = 1; step <= 7; step++) await answer(step, 0);
  const before = await read(".rp-title");
  const { attempt_id } = await stored();
  const patterns = [{ urlPattern: origin + "/api/offer/claim" }];
  await cdp("Fetch.enable", { patterns: [...patterns, { urlPattern: origin + "/api/quiz/answer" }] });
  try {
    await click('a[href="/quiz?review=1"]');
    await answer(1, 1);
    await wait(() => visible($(".os-adaptive-pill")) && sessionStorage.orient_sleep_pending_answers);
    // First the server still has the previous answers. Then it has the new Q1 but no Q2.
    async function cannotClaim() {
      await go("/result");
      assert.match(await read("main h1"), /finish the quiz first/i);
      assert.ok(!await evaluate(old => text("body").includes(old) || !!$("#claim-gate, .rp-title"), before));
      const session = await stored();
      assert.equal(session.attempt_id, attempt_id);
      assert.equal(session.brief, undefined);
      assert.equal(session.offer, undefined);
      assert.equal(claims.length, 0);
      assert.equal((await api("/__fixture/state")).tables.v2_offers, 0);
      await click('a[href="/quiz"]');
      await wait(() => visible($(".os-adaptive-pill")) && !$(".os-quiz-locked"));
    }
    await cannotClaim();
    assert.ok(failedAnswers.some(a => a.attempt_id === attempt_id && a.step_index === 0 && a.answer_index === 1));
    assert.equal(JSON.parse((await stored()).pending_answers)[0], 1);
    await cdp("Fetch.enable", { patterns });
    await click(".os-quiz-nav button:first-child");
    await answer(1, 1);
    await wait(() => visible($(".os-adaptive-pill")) && !sessionStorage.orient_sleep_pending_answers);
    const partial = JSON.parse((await stored()).answers);
    assert.equal(partial[0], 1);
    assert.equal(partial[1], undefined);
    await cannotClaim();
    await answer(2, 1);
    await click(".os-quiz-nav button:nth-child(2)");
    assert.notEqual(await read(".rp-title"), before);
    const result = await api("/api/quiz/result", { attempt_id });
    assert.deepEqual(result.answers, { 0: 1, 1: 1, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
    await profile(result, await api("/api/quiz/schema"));
    const email = "acceptance@example.invalid";
    await fill("#os-claim-email", email);
    await click('#claim-gate [type="submit"]');
    const code = await read(".os-code-value");
    assert.deepEqual(claims.map(c => c.attempt_id), [attempt_id]);
    const visitor = await api("/api/team/visitor", { scope: "real", email });
    assert.equal(visitor.offer.code, code);
    assert.deepEqual(visitor.answers, result.answers);
    assert.equal(visitor.ai_result.headline, result.brief.headline);
    assert.equal((await api("/__fixture/state")).tables.v2_offers, 1);
    return before + " -> " + result.brief.headline;
  } finally {
    await cdp("Fetch.disable");
  }
}

const testMode = /test[- ]mode.*no (?:real )?charge/i;
async function checkout() {
  const code = await read(".os-code-value");
  await click('a[href^="/checkout?"]');
  assert.match(await read(".os-checkout-test"), testMode);
  await click(".os-checkout-card .os-btn-primary");
  await click('form[method="post"] button[name="cancel"]');
  assert.match(await read(".os-banner-info"), /payment canceled\. your code still works/i);
  assert.ok(await wait(() => location.search.includes("canceled=1") && text(".os-apply-btn.is-applied")));
  await checkMobile("checkout-canceled");
  await click(".os-checkout-card .os-btn-primary");
  await click('form[method="post"] button:first-child');
  assert.match(await read(".os-receipt-note"), testMode);
  assert.ok((await read(".os-receipt-facts")).includes(code));
  await checkMobile("receipt");
  await checkMobile("offer", "/offer");
  await checkMobile("result", "/result");
  await checkMobile("home", "/");
}

async function unlock(scope) {
  await go("/team?scope=" + scope);
  await fill("#team-key", teamKey);
  await click('.ci-auth-form button[type="submit"]');
  await read(".vd-groups");
  assert.match(await read('[aria-label="Traffic scope"] [aria-pressed="true"]'),
    scope === "synthetic" ? /simulated/i : /live/i);
}

const simulation = ".ix-actions button[aria-busy]";
async function visits(count) {
  const details = '[aria-label="Details for Insights"]';
  if (await evaluate(s => $(s)?.ariaExpanded === "false", details)) await click(details);
  return wait((expected, button) => {
    const actual = text('[data-metric="visits"] .ix-tile-value');
    return actual === expected && $(button)?.ariaBusy === "false" && text(button);
  }, count, simulation);
}
async function cap() {
  const first = await visits("14,100");
  assert.match(first, /simulate 500/i);
  await click(simulation);
  const last = await visits("14,600");
  await openTab("Pricing");
  const pricing = await read(".px-update");
  await openTab("Insights");
  await visits("14,600");
  await click(simulation);
  const reset = await visits("4,100");
  const notice = await read(".ci-toast-float");
  assert.match(last, /restart/i);
  assert.match(pricing, /restart/i, "Pricing must also warn before restarting: " + pricing);
  assert.match(reset, /simulate 500/i);
  assert.match(notice, /simulation restarted.*4,100/i);
  return `14,100 (${first}), 14,600 (${last}), ${notice.split("\n")[0]}`;
}

// Read the actual export's name and first line before Chrome writes anything to disk.
async function csv() {
  await evaluate(() => {
    window.exported = null;
    // Read the Blob directly. The site's CSP prevents fetching its blob URL.
    const create = URL.createObjectURL;
    URL.createObjectURL = blob => {
      URL.createObjectURL = create;
      window.csvText = blob.text();
      return create(blob);
    };
    document.addEventListener("click", async function capture(event) {
      if (!event.target.matches("a[download]")) return;
      document.removeEventListener("click", capture, true);
      event.preventDefault();
      const { download } = event.target;
      const content = await window.csvText;
      window.exported = [download, content.split(/\r?\n/)[0]];
    }, { capture: true });
  });
  await click('[aria-label="Export CSV"]');
  const [name, header] = await wait(() => window.exported);
  assert.match(header, /is_synthetic/);
  return name + " " + header;
}

async function openTab(name) {
  await evaluate(name => [...document.querySelectorAll(".ci-nav-btn-left")].find(el => el.innerText.trim() === name).click(), name);
  await wait(name => text(".ci-page-title") === name && text(".ci-main"), name);
}

async function labels(simulated) {
  const issues = [];
  const tabs = await evaluate(() => [...document.querySelectorAll(".ci-nav-btn-left")].map(el => el.innerText.trim()));
  assert.equal(tabs.length, 7);
  for (const tab of tabs) {
    await openTab(tab);
    if (tab === "Insights") {
      await read(".vd-groups");
      if (!await evaluate(() => visible($('[data-metric="visits"]')))) await click('[aria-label="Details for Insights"]');
    }
    if (tab.startsWith("People")) {
      await click('[aria-label="People list mode"] button:last-child');
      if (!simulated) await fill("#ci-people-query", "fixture0@example.invalid");
      await wait(live => {
        const row = [...document.querySelectorAll(".ci-person-row")].find(el =>
          visible(el) && (!live || el.innerText.includes("fixture0@example.invalid")));
        if (!row) return false;
        row.click();
        return true;
      }, !simulated);
      await wait(live => text(".ci-diagnosis") && (!live || text(".ci-xray-email") === "fixture0@example.invalid"), !simulated);
    }
    if (!simulated && (tab === "Insights" || tab.startsWith("People"))) {
      const file = await csv();
      if (!/test[-_ ]mode|test[-_ ]orders|no[-_ ](?:real[-_ ])?charge/i.test(file)) issues.push("TODO TeamPage.tsx:571 mark CSV as test mode: " + file);
    }
    if (!simulated) {
      // Include drill-downs such as orders in the buyer-score sample on Method & Health.
      await evaluate(() => document.querySelectorAll(".ci-main details").forEach(el => { el.open = true; }));
    }
    const body = await read(".ci-main");

    if (simulated) {
      const selector = '[aria-label="Traffic scope"] [aria-pressed="true"]';
      for (const bottom of [false, true]) {
        const marker = await evaluate(async (s, end) => {
          scrollTo({ top: end ? document.body.scrollHeight : 0, behavior: "instant" });
          await new Promise(requestAnimationFrame);
          const rect = $(s).getBoundingClientRect();
          return rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth && text(s);
        }, selector, bottom);
        if (!/simulated/i.test(marker)) issues.push("TODO TeamPage.tsx:877 keep the marker visible on " + tab);
      }
      if (tab === "Insights") {
        const next = await read(".vd-groups section:last-child");
        if (!/simulat/i.test(next)) issues.push("qualify simulated recommendations: " + next);
      }
      if (tab.startsWith("People") && !/simulat/i.test(await read(".ci-diagnosis"))) issues.push("Visitor recommendation");
      if (tab.startsWith("Funnel")) {
        if (!/simulat/i.test(await read('[data-metric="channel_action"]'))) issues.push("Channel action");
        if (/^(pause|scale|hold)$/im.test(body)) issues.push("Unqualified channel recommendation");
      }
      if (tab === "Pricing" && !/simulat/i.test(await read(".px-buyers thead"))) issues.push("Pricing recommendation");
      if (tab === "Onboarding" && !/simulat/i.test(await read('[aria-label="Question Value"] .ix-head'))) {
        issues.push("Quiz question recommendations");
      }
    } else {
      if (tab === "Insights" || tab.startsWith("Funnel")) {
        const tile = await read('[data-metric="orders"]');
        assert.match(tile, /\b4\b/);
        assert.match(tile, /\$82\.00/);
        if (!/test/i.test(tile)) issues.push("Orders and revenue tile on " + tab);
      }
      if (/live orders|live revenue/i.test(body)) issues.push("Live orders: " + tab);
      if (/\b(orders?|revenue|receipts?|bought|paid|profit)\b/i.test(body) && !testMode.test(await read(".ci-workspace"))) {
        issues.push("TODO TeamPage.tsx:961 mark test mode and no charge on " + tab);
      }
      if (tab.startsWith("People")) {
        const visitor = await read(".ci-xray-pane");
        assert.match(visitor, /\$22/);
        if (!testMode.test(visitor)) issues.push("Visitor test mode");
        if (!/test/i.test(await read('.ci-person-row[aria-current="true"]'))) issues.push("Paid visitor badge");
      }
    }
    if (simulated) await checkMobile("team:" + tab);
  }
  if (issues.length) throw new Error(issues.join("\n"));
  return tabs.join(", ");
}

async function group(name, check) {
  try {
    const details = await check();
    console.log("ok " + name + (details ? " | " + details : ""));
  } catch (error) {
    process.exitCode = 1;
    console.error("FAIL", name, error.message);
  }
}

const out = mkdtempSync(join(tmpdir(), "orient_browser_"));
let browser;
function launch() {
  browser = start(chrome, [
    "--headless", "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(out, "profile")}`, "--remote-debugging-pipe", "--window-size=1440,1000",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank",
  ], ["ignore", "ignore", "ignore", "pipe", "pipe"]);
  return browser;
}
try {
  await fixture("sparse", async () => {
    await unlock("real");
    await group("live labels", () => labels(false));
  });
  await fixture("two-offers", log => group("offer A to B and back", () => switchOffers(log)));
  await fixture("empty", async () => {
    await group("edit and claim", editAnswers);
    await group("test checkout and receipt", checkout);
  });
  await fixture("sim-21", async () => {
    await unlock("synthetic");
    await group("simulation cap", cap);
    await group("simulated labels", () => labels(true));
  });
} finally {
  await stop(browser);
  rmSync(out, { recursive: true, force: true, maxRetries: 3 });
}
