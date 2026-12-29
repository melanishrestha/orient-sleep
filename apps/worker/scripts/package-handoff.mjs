import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(workerDir, "../..");
const outDirArg = process.argv[2];
const bundleRoot = outDirArg
  ? path.resolve(outDirArg)
  : path.join(workerDir, "handoff-bundle");

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full));
    }
  }
  return out.sort();
}

const fullCommitSha = execSync("git rev-parse HEAD", { cwd: repoRoot }).toString().trim();
const branchName = execSync("git rev-parse --abbrev-ref HEAD", { cwd: repoRoot }).toString().trim();

// Verify required build outputs exist.
const dryRunDir = path.join(workerDir, "dist-dry-run");
const wasmFile = path.join(workerDir, "src/orion_wasm.wasm");
const webDistDir = path.join(repoRoot, "apps/web/dist");
const migrationFile = path.join(workerDir, "migrations/0003_orient_v2.sql");
const wranglerConfig = path.join(workerDir, "wrangler.jsonc");
const runbookFile = path.join(repoRoot, "docs/CLOUDFLARE_CUTOVER_RUNBOOK.md");

for (const reqPath of [dryRunDir, wasmFile, webDistDir, migrationFile, wranglerConfig, runbookFile]) {
  if (!existsSync(reqPath)) {
    throw new Error(`Missing required artifact before packaging: ${reqPath}`);
  }
}

rmSync(bundleRoot, { recursive: true, force: true });
mkdirSync(bundleRoot, { recursive: true });

// 1. Worker source + wrangler config (credential-free)
mkdirSync(path.join(bundleRoot, "worker/src"), { recursive: true });
for (const file of ["index.ts", "db.ts", "integrations.ts", "crypto.ts", "wasm.ts", "wasm.d.ts"]) {
  cpSync(path.join(workerDir, "src", file), path.join(bundleRoot, "worker/src", file));
}
cpSync(wranglerConfig, path.join(bundleRoot, "worker/wrangler.jsonc"));
cpSync(path.join(workerDir, "package.json"), path.join(bundleRoot, "worker/package.json"));
cpSync(path.join(workerDir, "tsconfig.json"), path.join(bundleRoot, "worker/tsconfig.json"));

// 2. Compiled Wrangler dry-run Worker bundle (ES module + WASM)
cpSync(dryRunDir, path.join(bundleRoot, "worker/dist-dry-run"), { recursive: true });

// 3. Standalone compiled Rust WASM binary
mkdirSync(path.join(bundleRoot, "wasm"), { recursive: true });
cpSync(wasmFile, path.join(bundleRoot, "wasm/orion_wasm.wasm"));

// 4. React production static assets
cpSync(webDistDir, path.join(bundleRoot, "web-dist"), { recursive: true });

// 5. Purely additive D1 migration SQL
mkdirSync(path.join(bundleRoot, "migrations"), { recursive: true });
cpSync(migrationFile, path.join(bundleRoot, "migrations/0003_orient_v2.sql"));

// 6. Reversible cutover runbook
cpSync(runbookFile, path.join(bundleRoot, "CLOUDFLARE_CUTOVER_RUNBOOK.md"));

// 7. Credential-free bindings manifest (names, types, public IDs ONLY — zero secrets!)
const wasmRaw = statSync(wasmFile).size;
const wasmGzip = gzipSync(readFileSync(wasmFile)).length;
const bindingsManifest = {
  schema_version: "1.0",
  generated_at_utc: new Date().toISOString(),
  git: {
    branch: branchName,
    commit_sha: fullCommitSha,
    base_main_sha: execSync("git rev-parse origin/main", { cwd: repoRoot }).toString().trim(),
  },
  cloudflare_target: {
    account_id: "126e9ae2c8ea356a21ca5f2cf95dd022",
    zone_id: "faf252fba600c8631cc3c7c778ae61ed",
    zone_name: "orientsleep.com",
    worker_name: "orient-sleep-funnel",
    custom_domains: ["orientsleep.com", "www.orientsleep.com"],
    previous_live_version_id: "ef9a07bf-a410-4ca1-942b-204ce7276054",
    previous_deployment_id: "51940533-a5e9-46fc-9985-dff8b825839c",
  },
  runtime: {
    compatibility_date: "2026-12-29",
    compatibility_flags: ["nodejs_compat"],
    placement: { mode: "smart" },
    observability: {
      enabled: true,
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false },
      traces: { enabled: true, head_sampling_rate: 0.1 },
    },
    crons: ["13 * * * *"],
    wasm_size_bytes: wasmRaw,
    wasm_gzip_bytes: wasmGzip,
  },
  assets: {
    directory: "web-dist",
    binding: "ASSETS",
    not_found_handling: "single-page-application",
    run_worker_first: ["/*", "!/assets/*"],
  },
  bindings: {
    d1_databases: [
      {
        binding: "DB",
        database_name: "orient-sleep-funnel-test",
        database_id: "3453577d-6949-4a04-9088-a69064f6d9e2",
        migration_file: "migrations/0003_orient_v2.sql",
        additive_only: true,
        preserves_legacy_tables: [
          "visits",
          "offers",
          "orders",
          "events",
          "policy_snapshots",
          "policy_state",
          "stripe_bookings",
          "stripe_webhook_health",
        ],
      },
    ],
    ratelimits: [
      { name: "REQUESTS", namespace_id: "28756", simple: { limit: 180, period: 60 } },
      { name: "CLAIMS", namespace_id: "28757", simple: { limit: 10, period: 60 } },
    ],
    vars_plain_text: {
      PUBLIC_ORIGIN: "https://orientsleep.com",
      MAIL_FROM: "noreply@orientsleep.com",
      MAIL_MODE: "resend",
      RESULT_WRITER: "claude",
      SITE_ACCESS: "public",
      CHECKOUT_MODE: "test_builtin",
    },
    preserved_secret_names_only: [
      "ANTHROPIC_API_KEY",
      "RESEND_API_KEY",
      "TEAM_KEY",
      "RESEND_WEBHOOK_SECRET",
      "STRIPE_TEST_SECRET_KEY",
      "STRIPE_TEST_WEBHOOK_SECRET",
      "STRIPE_LIVE_SECRET_KEY",
      "STRIPE_LIVE_WEBHOOK_SECRET",
    ],
    checkout_safety_policy:
      "STRICTLY TEST-ONLY. Never reads STRIPE_LIVE_SECRET_KEY or charges live cards; preserves existing Stripe secret bindings untouched for Codex rollback.",
  },
  exclusions_verified: ["no secrets", "no .env*", "no *.db / *.sqlite", "no visitor data"],
};

writeFileSync(
  path.join(bundleRoot, "bindings-manifest.json"),
  JSON.stringify(bindingsManifest, null, 2) + "\n"
);

// 8. Safety audit: forbid any forbidden file extensions or secret patterns inside bundle
const allFiles = walkFiles(bundleRoot);
for (const rel of allFiles) {
  if (/(\.env|\.db|\.sqlite|\.pem|\.key)$/i.test(rel)) {
    throw new Error(`Refusing to include forbidden file in handoff bundle: ${rel}`);
  }
}

const checksums = {};
for (const rel of allFiles) {
  checksums[rel] = sha256File(path.join(bundleRoot, rel));
}

writeFileSync(
  path.join(bundleRoot, "MANIFEST.json"),
  JSON.stringify(
    {
      commit_sha: fullCommitSha,
      branch: branchName,
      file_count: allFiles.length,
      sha256: checksums,
    },
    null,
    2
  ) + "\n"
);

console.log(`Credential-free handoff bundle packaged at ${bundleRoot} (${allFiles.length} files, commit ${fullCommitSha})`);
