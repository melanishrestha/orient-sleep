import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const workerDir = fileURLToPath(new URL("../apps/worker/", import.meta.url));
const dryRunDir = join(workerDir, "dist-dry-run");
const require = createRequire(join(workerDir, "package.json"));
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { unstable_readConfig } = require("wrangler");
const config = unstable_readConfig({ config: join(workerDir, "wrangler.jsonc") });
const db = config.d1_databases.find(binding => binding.binding === "DB");
const site = { TURNSTILE_SITE_KEY: "local-site" };
const secret = { TURNSTILE_SECRET_KEY: "local-secret" };
const valid = { success: true, hostname: "orientsleep.com", action: "offer_claim" };
const calls = [];
let reply;

let tempPersistDir = null;
let persistDir = process.argv[2];
if (!persistDir) {
  tempPersistDir = mkdtempSync(join(tmpdir(), "orient_turnstile_d1_"));
  persistDir = tempPersistDir;
  const schemaPath = join(tempPersistDir, "schema.sql");
  const migrationsDir = join(workerDir, "migrations");
  const schemaSql = readdirSync(migrationsDir)
    .filter(f => f.endsWith(".sql"))
    .sort()
    .map(f => readFileSync(join(migrationsDir, f), "utf8"))
    .join("\n");
  writeFileSync(schemaPath, schemaSql, "utf8");
  execFileSync(
    join(workerDir, "node_modules", ".bin", "wrangler"),
    ["d1", "execute", "DB", "--local", "--persist-to", tempPersistDir, "--file", schemaPath],
    { cwd: workerDir, stdio: "ignore" }
  );
}

async function siteverify(request) {
  const form = new URLSearchParams(await request.text());
  calls.push({
    url: request.url,
    method: request.method,
    secret: form.get("secret"),
    token: form.get("response"),
  });
  return reply ?? new Response(null, { status: 500 });
}

function worker(name, keys) {
  return {
    name,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    modules: [
      { type: "ESModule", path: "index.js", contents: readFileSync(join(dryRunDir, "index.js"), "utf8") },
      ...readdirSync(dryRunDir).filter(file => file.endsWith(".wasm"))
        .map(file => ({ type: "CompiledWasm", path: file, contents: readFileSync(join(dryRunDir, file)) })),
    ],
    bindings: { PUBLIC_ORIGIN: config.vars.PUBLIC_ORIGIN, MAIL_MODE: "preview", RESULT_WRITER: "rules_fallback", ...keys },
    d1Databases: { DB: db.preview_database_id ?? db.database_id },
    outboundService: siteverify,
  };
}

const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  resourcePersistencePath: join(persistDir, "v3"),
  workers: [worker("enabled", { ...site, ...secret }), worker("site-only", site), worker("secret-only", secret)],
}));

async function prepareClaim(name, enabled) {
  const app = await mf.getWorker(name);
  const base = "http://127.0.0.1/api/";
  const response = await app.fetch(base + "config");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const settings = await response.json();
  assert.equal(settings.turnstile_enabled, enabled, name);
  assert.equal(settings.turnstile_site_key, enabled ? site.TURNSTILE_SITE_KEY : null, name);

  async function post(path, body, status = 200) {
    const res = await app.fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    const token = body["cf-turnstile-response"] ?? body.turnstile_token ?? "";
    assert.equal(res.status, status, `${name} ${path} ${token.slice(0, 24)}: ${JSON.stringify(data)}`);
    return data;
  }

  const { attempt_id } = await post("visit/start", {});
  for (let step_index = 0; step_index < 7; step_index++) {
    await post("quiz/answer", { attempt_id, step_index, answer_index: 0 });
  }
  await post("quiz/result", { attempt_id });
  return async ({ token, mock, error, field = "cf-turnstile-response" } = {}) => {
    reply = mock;
    const body = { attempt_id, email: name + "@example.invalid", [field]: token };
    const data = await post("offer/claim", body, error ? 403 : 200);
    assert.deepEqual(calls.splice(0), mock ? [{
      url: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      method: "POST",
      secret: secret.TURNSTILE_SECRET_KEY,
      token,
    }] : [], name);
    if (error) assert.equal(data.code, error, token);
    else assert.ok(data.code, name);
    return data.code;
  };
}

try {
  const claim = await prepareClaim("enabled", true);
  await claim({ error: "turnstile_required" });
  await claim({ token: "x".repeat(2049), error: "turnstile_required" });
  for (const [token, mock] of [
    ["rejected", Response.json({ ...valid, success: false })],
    ["wrong-host", Response.json({ ...valid, hostname: "example.com" })],
    ["empty-action", Response.json({ ...valid, action: "" })],
    ["wrong-action", Response.json({ ...valid, action: "other" })],
    ["unavailable", Response.json(valid, { status: 503 })],
    ["malformed", new Response("{")],
  ]) {
    await claim({ token, mock, error: "turnstile_failed" });
  }
  const code = await claim({ token: "apex", mock: Response.json(valid) });
  const www = { ...valid, hostname: "www.orientsleep.com" };
  assert.equal(await claim({ token: "www", mock: Response.json(www), field: "turnstile_token" }), code);
  assert.equal(await claim({ token: "repeat", mock: Response.json(valid) }), code);

  for (const name of ["site-only", "secret-only"]) {
    const unguardedClaim = await prepareClaim(name, false);
    await unguardedClaim();
  }
} finally {
  await mf.dispose();
  if (tempPersistDir) {
    rmSync(tempPersistDir, { recursive: true, force: true });
  }
}
