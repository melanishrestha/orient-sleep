import wasmModule from "./orion_wasm.wasm";

interface WasmExports {
  memory: WebAssembly.Memory;
  wasm_alloc(len: number): number;
  wasm_dealloc(ptr: number, len: number): void;
  wasm_dispatch(reqPtr: number, reqLen: number): bigint;
}

export class WasmDispatchError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedExports: WasmExports | null = null;
let cachedQuizSchema: { data: unknown; json: string; etag: string } | null = null;

function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function getWasmExports(): WasmExports {
  if (!cachedExports) {
    const instance = new WebAssembly.Instance(wasmModule, {});
    cachedExports = instance.exports as unknown as WasmExports;
  }
  return cachedExports;
}

/**
 * Dispatches synchronously into a single isolate-local Rust WASM instance.
 * Only deterministic, zero-PII synthetic datasets are cached in WASM memory;
 * all live visitor/order operations remain stateless, and any trap resets the instance.
 */
export function callWasm<T>(op: string, payload: unknown = null): T {
  const exports = getWasmExports();

  const reqBytes = encoder.encode(JSON.stringify({ op, payload }));
  let reqPtr = 0;
  let packed: bigint;
  try {
    reqPtr = exports.wasm_alloc(reqBytes.length);
    new Uint8Array(exports.memory.buffer, reqPtr, reqBytes.length).set(reqBytes);
    try {
      packed = exports.wasm_dispatch(reqPtr, reqBytes.length);
    } finally {
      exports.wasm_dealloc(reqPtr, reqBytes.length);
    }
  } catch (err) {
    cachedExports = null;
    cachedQuizSchema = null;
    throw err;
  }

  const resPtr = Number((packed >> 32n) & 0xffffffffn);
  const resLen = Number(packed & 0xffffffffn);
  let resJson: string;
  try {
    const view = new Uint8Array(exports.memory.buffer, resPtr, resLen);
    resJson = decoder.decode(view);
  } catch (err) {
    cachedExports = null;
    cachedQuizSchema = null;
    throw err;
  } finally {
    if (cachedExports) {
      exports.wasm_dealloc(resPtr, resLen);
    }
  }

  const parsed = JSON.parse(resJson) as
    | { ok: true; data: T }
    | { ok: false; status: number; error: string };

  if (!parsed.ok) {
    throw new WasmDispatchError(parsed.status || 500, parsed.error || "WASM dispatch error");
  }
  return parsed.data;
}

/** Returns the immutable quiz schema parsed once per isolate along with pre-serialized JSON and weak ETag. */
export function getCachedQuizSchema<T = unknown>(): { data: T; json: string; etag: string } {
  if (!cachedQuizSchema) {
    const data = callWasm<T>("quiz_schema");
    const json = JSON.stringify(data);
    cachedQuizSchema = { data, json, etag: `W/"qs-${fnv1aHex(json)}-${json.length}"` };
  }
  return cachedQuizSchema as { data: T; json: string; etag: string };
}
