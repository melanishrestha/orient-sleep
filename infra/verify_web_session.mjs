// Checks the browser session rules without a browser: storage falls back to memory under Node.
import { build } from "../apps/web/node_modules/esbuild/lib/main.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "orient_session_"));
try {
  const file = join(out, "session.mjs");
  await build({
    entryPoints: [join(repo, "apps/web/src/api/session.ts")],
    outfile: file,
    format: "esm",
    bundle: true,
    logLevel: "silent",
  });
  const { session, adoptAttempt, settleOffer, hasUnsavedAnswers, isCurrentAttempt } = await import(pathToFileURL(file).href);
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

  console.log("ALL 7 WEB SESSION CHECKS PASSED");
} finally {
  rmSync(out, { recursive: true, force: true });
}
