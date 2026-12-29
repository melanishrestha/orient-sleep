// Checks the browser session rules without a browser: storage falls back to memory under Node.
import { build } from "../apps/web/node_modules/esbuild/lib/main.js";
import { mkdtempSync, rmSync } from "node:fs";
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
  const { session, adoptAttempt } = await import(pathToFileURL(file).href);
  const RESULT = ["orient_sleep_brief", "orient_sleep_answers", "orient_sleep_branch_key", "orient_sleep_step"];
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

  console.log("ALL 3 WEB SESSION CHECKS PASSED");
} finally {
  rmSync(out, { recursive: true, force: true });
}
