import { execSync } from "node:child_process";
import { copyFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(workerDir, "../..");
const wasmOnly = process.argv.includes("--wasm-only");

function run(cmd, cwd = repoRoot) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

run("cargo build --manifest-path crates/Cargo.toml --target wasm32-unknown-unknown --profile wasm-release -p orion-wasm");

const srcWasm = path.join(repoRoot, "crates/target/wasm32-unknown-unknown/wasm-release/orion_wasm.wasm");
const dstWasm = path.join(workerDir, "src/orion_wasm.wasm");
copyFileSync(srcWasm, dstWasm);

const rawBytes = statSync(dstWasm).size;
const gzBytes = gzipSync(readFileSync(dstWasm)).length;
console.log(
  `WASM ready: ${dstWasm} | raw=${rawBytes} bytes (${(rawBytes / 1024).toFixed(1)} KiB) | gzip=${gzBytes} bytes (${(gzBytes / 1024).toFixed(1)} KiB)`
);
if (rawBytes > 10 * 1024 * 1024) {
  throw new Error(`WASM binary exceeds Cloudflare 10 MiB limit (${rawBytes} bytes)`);
}

if (!wasmOnly) {
  run("npm --prefix apps/web run build");
}
