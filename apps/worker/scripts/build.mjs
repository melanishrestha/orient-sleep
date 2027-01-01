import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(workerDir, "../..");
const wasmOnly = process.argv.includes("--wasm-only");
const home = homedir();
const cargoHome = path.resolve(process.env.CARGO_HOME || path.join(home, ".cargo"));

function run(cmd, env = process.env) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: repoRoot, stdio: "inherit", env });
}

const { RUSTFLAGS = "", CARGO_ENCODED_RUSTFLAGS, ...baseEnv } = process.env;
const inheritedFlags = CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? RUSTFLAGS.split(/\s+/);
const rustflags = [
  ...inheritedFlags.filter(Boolean),
  `--remap-path-prefix=${home}=/home`,
  `--remap-path-prefix=${cargoHome}=/cargo`,
  `--remap-path-prefix=${repoRoot}=/repo`,
];

run("cargo build --manifest-path crates/Cargo.toml --target wasm32-unknown-unknown --profile wasm-release -p orion-wasm", {
  ...baseEnv,
  CARGO_ENCODED_RUSTFLAGS: rustflags.join("\x1f"),
});

const srcWasm = path.join(repoRoot, "crates/target/wasm32-unknown-unknown/wasm-release/orion_wasm.wasm");
const dstWasm = path.join(workerDir, "src/orion_wasm.wasm");
let hasWasmOpt = false;
try {
  execSync("command -v wasm-opt >/dev/null 2>&1", { stdio: "ignore" });
  hasWasmOpt = true;
} catch {
  // wasm-opt not installed in environment; use rustc/LLD wasm-release output directly.
}
if (hasWasmOpt) {
  run(
    `wasm-opt -Oz --enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types --strip-debug "${srcWasm}" -o "${srcWasm}"`
  );
}
const wasm = readFileSync(srcWasm);
for (const dir of [home, cargoHome, repoRoot]) {
  if (wasm.includes(dir)) throw new Error("WASM binary contains a local build path");
}
if (wasm.length > 10 * 1024 * 1024) {
  throw new Error(`WASM binary exceeds Cloudflare 10 MiB limit (${wasm.length} bytes)`);
}
writeFileSync(dstWasm, wasm);

const gzBytes = gzipSync(wasm).length;
console.log(
  `WASM ready: ${path.relative(repoRoot, dstWasm)} | raw=${wasm.length} bytes (${(wasm.length / 1024).toFixed(1)} KiB) | gzip=${gzBytes} bytes (${(gzBytes / 1024).toFixed(1)} KiB)`
);

if (!wasmOnly) {
  run("npm --prefix apps/web run build");
}
