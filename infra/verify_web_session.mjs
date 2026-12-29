// Node checks use in-memory storage. When Chrome is installed, exercise the actual quiz
// with an isolated file, virtual time, and a stub for every request. No server needed.
import { build } from "../apps/web/node_modules/esbuild/lib/main.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "orient_session_"));
try {
  const file = join(out, "session.cjs");
  await build({
    stdin: {
      contents: `
        export * from "./api/session";
        export { nightProfileFor } from "./api/quizSchema";
        import { renderToStaticMarkup } from "react-dom/server";
        import { PersonalSleepProfileChart } from "./components/PersonalSleepProfileChart";
        import { ThermalCurveSvg } from "./components/ThermalCurveSvg";
        export const chart = (night, answers) =>
          renderToStaticMarkup(<PersonalSleepProfileChart night={night} answers={answers} />);
        export const curve = night => renderToStaticMarkup(<ThermalCurveSvg night={night} />);
      `,
      resolveDir: join(repo, "apps/web/src"),
      loader: "tsx",
    },
    outfile: file,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
    bundle: true,
    logLevel: "silent",
  });
  const { session, adoptAttempt, settleOffer, hasUnsavedAnswers, isCurrentAttempt, nightProfileFor, chart, curve } =
    (await import(pathToFileURL(file).href)).default;
  const RESULT = ["orient_sleep_brief", "orient_sleep_answers", "orient_sleep_pending_answers", "orient_sleep_branch_key", "orient_sleep_step"];
  const seed = (attempt) => {
    session.setItem("orient_sleep_attempt_id", attempt);
    for (const key of RESULT) session.setItem(key, `${key}:${attempt}`);
    session.setItem("orient_sleep_offer", "offer");
  };

  // Opening an offer from a different attempt must not keep the earlier attempt's result.
  seed("attempt-a");
  adoptAttempt("attempt-b");
  assert.equal(session.getItem("orient_sleep_attempt_id"), "attempt-b");
  for (const key of RESULT) assert.equal(session.getItem(key), null, `${key} must be dropped on switch`);
  assert.equal(session.getItem("orient_sleep_offer"), "offer", "the offer itself is handled by the offer page");

  // The same attempt keeps its result.
  seed("attempt-a");
  adoptAttempt("attempt-a");
  for (const key of RESULT) assert.equal(session.getItem(key), `${key}:attempt-a`);

  // An empty id changes nothing.
  adoptAttempt("");
  assert.equal(session.getItem("orient_sleep_attempt_id"), "attempt-a");
  assert.equal(session.getItem("orient_sleep_brief"), "orient_sleep_brief:attempt-a");

  // A used code is marked and an unknown one dropped; another code's offer is untouched.
  const offer = { code: "ORIENT-AAAAAA", discount_cents: 600, redeemed: false };
  const saved = () => JSON.parse(session.getItem("orient_sleep_offer"));
  session.setItem("orient_sleep_offer", JSON.stringify(offer));
  settleOffer("ORIENT-BBBBBB", "used");
  settleOffer("ORIENT-BBBBBB", "unknown");
  assert.deepEqual(saved(), offer);
  settleOffer(" orient-aaaaaa ", "used");
  assert.deepEqual(saved(), { ...offer, redeemed: true });
  settleOffer("ORIENT-AAAAAA", "unknown");
  assert.equal(saved(), null);
  session.setItem("orient_sleep_offer", "not json");
  settleOffer("ORIENT-AAAAAA", "used");

  // Every request on the offer, checkout and receipt pages can be aborted, so none can hang forever.
  for (const page of ["OfferPage", "CheckoutPage", "ReceiptPage"]) {
    const calls = readFileSync(join(repo, `apps/web/src/pages/${page}.tsx`), "utf8").split(/\bfetch\(/).slice(1);
    assert.ok(calls.length > 0, page);
    for (const call of calls) assert.match(call.slice(0, call.indexOf(";")), /\bsignal\b/, `${page} has a fetch without a signal`);
  }

  // A save queued under one attempt is ignored once the browser has moved to another.
  assert.equal(isCurrentAttempt("attempt-a"), true);
  adoptAttempt("attempt-b");
  assert.equal(isCurrentAttempt("attempt-a"), false, "a late reply for the old attempt must be ignored");
  assert.equal(isCurrentAttempt("attempt-b"), true);
  session.removeItem("orient_sleep_attempt_id");
  assert.equal(isCurrentAttempt("attempt-b"), false);
  assert.equal(isCurrentAttempt(""), false);

  // An edit that never saved marks the server's result as stale until it is saved or the attempt changes.
  adoptAttempt("attempt-b");
  assert.equal(hasUnsavedAnswers(), false);
  session.setItem("orient_sleep_pending_answers", '{"1":2}');
  assert.equal(hasUnsavedAnswers(), true);
  adoptAttempt("attempt-c");
  assert.equal(hasUnsavedAnswers(), false, "one attempt's unsaved edits must not follow another");

  // Each Q1/Q2 pair gets a distinct profile and each Q3/Q4 pair a distinct score.
  const four = [0, 1, 2, 3];
  const schema = { night_profiles: four.map(q1 => four.map(q2 => ({
    heat: "possible", match_label: "Moderate", match_sub: "Some warmth clues",
    match_pct: four.map(q3 => four.map(q4 => 55 + 4 * q3 + q4)),
    window_label: `Window ${q1}/${q2}`, window: null, drivers: [],
    stages: [{ start: 0, span: 16, kind: "deep", label: "Deep" }],
    slots: [{ time: "10 PM", level: q1, note: `Sample ${q2}` }],
  }))) };
  let paths = 0;
  for (let prefix = 0; prefix < 4 ** 5; prefix++) {
    const sleep = Array.from({ length: 5 }, (_, i) => (prefix >> (2 * i)) & 3);
    const night = schema.night_profiles[sleep[0]][sleep[1]];
    const expected = chart(night, sleep);
    assert.match(expected, />Example Warmth Score</);
    assert.ok(expected.includes(`>${night.match_pct[sleep[2]][sleep[3]]}%<`));
    assert.match(expected, />Example Night/);
    assert.match(curve(night), />Example night</);
    for (const q6 of four) for (const q7 of four) {
      const answers = [...sleep, q6, q7];
      const selected = nightProfileFor(schema, answers);
      assert.equal(selected, night);
      assert.equal(chart(selected, answers), expected, `Chart changed for ${answers}`);
      paths++;
    }
  }
  assert.equal(paths, 16_384);
  console.log("7 web session checks and 16,384 quiz chart paths passed");
  await verifyQuizControls();
} finally {
  rmSync(out, { recursive: true, force: true });
}

async function verifyQuizControls() {
  const chrome = process.env.CHROME_PATH || [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].find(path => existsSync(path));
  if (!chrome) {
    console.log("Quiz DOM checks skipped. Set CHROME_PATH to run them.");
    return;
  }

  await build({
    stdin: {
      resolveDir: join(repo, "apps/web/src"),
      loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { MemoryRouter, Routes, Route } from "react-router-dom";
        import { QuizPage } from "./pages/QuizPage";
        import { adoptAttempt, session } from "./api/session";
        import { saveCachedSchema } from "./api/quizSchema";
        const mount = () => {
          const root = createRoot(document.querySelector("main"));
          flushSync(() => root.render(<MemoryRouter initialEntries={["/quiz"]}><Routes>
            <Route path="/quiz" element={<QuizPage />} />
            <Route path="*" element={<div id="navigated" />} />
          </Routes></MemoryRouter>));
          return () => root.unmount();
        };
        (${checkControls.toString()})(mount, adoptAttempt, session, saveCachedSchema)
          .then(() => document.body.textContent = "QUIZ_OK")
          .catch(err => document.body.textContent = String(err.stack || err));
      `,
    },
    bundle: true, jsx: "automatic", loader: { ".css": "empty" },
    outfile: join(out, "quiz.js"),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const page = join(out, "quiz.html");
  writeFileSync(page, '<!doctype html><body><main></main><script src="quiz.js"></script>');
  const result = execFileSync(chrome, [
    "--headless", "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(out, "profile")}`, "--virtual-time-budget=18000", "--dump-dom", pathToFileURL(page).href,
  ], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(result, /<body>QUIZ_OK<\/body>/);
  console.log("Quiz cancellation, keyboard, queued save and late result checks passed");
}

async function checkControls(mount, adopt, storage, cache) {
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const key = (target, key, flags) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...flags }));
  const options = [0, 1, 2, 3].map(index => ({ index, label: String(index) }));
  const question = step_index => ({ step_index, options, key: String(step_index), title: "Step " + step_index });
  cache({ total_steps: 7, q1: question(0), q2_branches: { heat_trap: question(1) },
    shared_questions: [2, 3, 4, 5, 6].map(question), night_profiles: [] });
  const calls = [];
  let reply;
  window.fetch = url => {
    calls.push(url);
    return new Promise(resolve => { reply = resolve; });
  };
  adopt("first");
  const unmount = mount();
  const radios = document.querySelectorAll('[role="radio"]');
  const back = document.querySelector(".os-quiz-nav button");
  for (const tag of ["input", "textarea", "select"]) document.body.append(document.createElement(tag));
  for (const target of document.querySelectorAll("input, textarea, select, a, .os-quiz-nav button")) {
    target.focus();
    for (const n of "1234") check(key(target, n), "Shortcut intercepted on " + target.tagName);
  }
  radios[0].focus();
  for (const mod of ["ctrlKey", "altKey", "metaKey", "shiftKey"]) {
    check(key(radios[0], "2", { [mod]: true }), "Shortcut intercepted with " + mod);
  }
  await wait(200);
  check(!calls.length, "An ignored shortcut submitted an answer");
  for (const cancel of [() => back.click(), () => key(radios[0], "ArrowLeft")]) {
    radios[0].focus();
    radios[0].click();
    await wait(20);
    check(radios[0].matches('.is-confirming[aria-checked="true"]'), "Missing tap confirmation");
    cancel();
    await wait(200);
    check(!document.querySelector('.is-confirming, .is-selected, [aria-checked="true"]'), "Stale tap");
    check(!calls.length && !storage.getItem("orient_sleep_pending_answers"), "Cancelled tap saved");
  }
  check(document.activeElement === radios[3], "ArrowLeft did not wrap within the group");
  key(radios[3], "ArrowLeft");
  check(document.activeElement === radios[2], "ArrowLeft left the question");
  key(radios[2], "Backspace");
  await wait(50);
  check(document.querySelector("#navigated"), "Keyboard Back did not navigate");
  unmount();

  const lastStep = attempt => {
    adopt(attempt);
    storage.setItem("orient_sleep_step", "6");
    storage.setItem("orient_sleep_answers", '{"0":0,"1":0,"2":0,"3":0,"4":0,"5":0}');
    const leave = mount();
    key(document.querySelector("h1"), "2");
    return leave;
  };
  for (const phase of ["tap", "answer", "result", "incomplete", "restart", "unsaved"]) {
    calls.length = 0;
    const leave = lastStep("old-" + phase);
    await wait(phase === "tap" ? 20 : 220);
    if (phase !== "tap" && phase !== "answer") {
      reply(Response.json({}));
      await wait(20);
      check(calls.at(-1) === "/api/quiz/result", "No result request");
    }
    if (phase === "restart") {
      reply(new Response(null, { status: 404 }));
      await wait(20);
      check(calls.at(-1) === "/api/visit/start", "Missing replacement visit");
    }
    if (phase !== "unsaved") adopt("new-" + phase);
    const answers = storage.getItem("orient_sleep_answers");
    storage.setItem("orient_sleep_brief", "new brief");
    const pending = phase === "result" ? null : '{"0":3}';
    if (pending) storage.setItem("orient_sleep_pending_answers", pending);
    if (phase !== "tap") reply(phase === "incomplete"
      ? Response.json({ code: "quiz_incomplete" }, { status: 400 })
      : Response.json({ headline: "old brief", visitor_id: "old", attempt_id: "replacement" }));
    await wait(1250);
    const expectedPosts = { tap: 0, answer: 1, result: 2, incomplete: 2, restart: 3, unsaved: 2 };
    check(calls.length === expectedPosts[phase], "Unexpected POST during " + phase);
    check(storage.getItem("orient_sleep_brief") === "new brief" &&
      storage.getItem("orient_sleep_pending_answers") === pending &&
      storage.getItem("orient_sleep_answers") === answers && !document.querySelector("#navigated"), "Stale " + phase);
    leave();
  }

  // A real 404 still recovers the quiz in order under the replacement visit.
  const posts = [];
  window.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === "/api/visit/start") return Response.json({ visitor_id: "v", attempt_id: "fresh" });
    posts.push([body.attempt_id, body.step_index]);
    if (url === "/api/quiz/answer") return Response.json({});
    if (body.attempt_id === "expired") return new Response(null, { status: 404 });
    return Response.json({ headline: "Current brief" });
  };
  const leave = lastStep("expired");
  await wait(1500);
  const expected = [["expired", 6], ["expired", undefined], ...[0, 1, 2, 3, 4, 5, 6, undefined].map(i => ["fresh", i])];
  check(JSON.stringify(posts) === JSON.stringify(expected), "Replay order or attempt changed");
  check(document.querySelector("#navigated") && !storage.getItem("orient_sleep_pending_answers") &&
    JSON.parse(storage.getItem("orient_sleep_brief")).headline === "Current brief", "Recovery failed");
  leave();
}
