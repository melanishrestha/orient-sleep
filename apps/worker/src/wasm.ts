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

/**
 * Instantiates the stateless compiled Rust WASM module per call so isolates
 * never retain mutable cross-request state in WASM linear memory.
 */
export function callWasm<T>(op: string, payload: unknown = null): T {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const exports = instance.exports as unknown as WasmExports;

  const reqBytes = encoder.encode(JSON.stringify({ op, payload }));
  const reqPtr = exports.wasm_alloc(reqBytes.length);
  new Uint8Array(exports.memory.buffer, reqPtr, reqBytes.length).set(reqBytes);

  let packed: bigint;
  try {
    packed = exports.wasm_dispatch(reqPtr, reqBytes.length);
  } finally {
    exports.wasm_dealloc(reqPtr, reqBytes.length);
  }

  const resPtr = Number((packed >> 32n) & 0xffffffffn);
  const resLen = Number(packed & 0xffffffffn);
  let resJson: string;
  try {
    const view = new Uint8Array(exports.memory.buffer, resPtr, resLen);
    resJson = decoder.decode(view);
  } finally {
    exports.wasm_dealloc(resPtr, resLen);
  }

  const parsed = JSON.parse(resJson) as
    | { ok: true; data: T }
    | { ok: false; status: number; error: string };

  if (!parsed.ok) {
    throw new WasmDispatchError(parsed.status || 500, parsed.error || "WASM dispatch error");
  }
  return parsed.data;
}
