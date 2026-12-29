const encoder = new TextEncoder();

export const SVIX_REPLAY_WINDOW_SECS = 300;
const MAX_SIGNATURE_HEADER_LEN = 4096;
const MAX_SIGNATURE_TOKENS = 10;
const STRICT_UNIX_TS_RE = /^\d{1,12}$/;

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  if (!a || !b || a.length > 1024 || b.length > 1024) {
    return false;
  }
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const xa = new Uint8Array(ha);
  const xb = new Uint8Array(hb);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(xa, xb);
  }
  let diff = 0;
  for (let i = 0; i < xa.length; i++) {
    diff |= (xa[i] ?? 0) ^ (xb[i] ?? 0);
  }
  return diff === 0;
}

export function randomSeedPair(): { seed_lo: number; seed_hi: number } {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  return { seed_lo: buf[0] ?? 0, seed_hi: buf[1] ?? 0 };
}

export function randomHex(bytesLen = 16): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

export async function verifySvixSignature(
  secret: string,
  svixId: string,
  svixTimestamp: string,
  svixSignature: string,
  rawBody: string,
  nowSecs: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (
    !secret ||
    !svixId ||
    !svixTimestamp ||
    !svixSignature ||
    svixId.length > MAX_SIGNATURE_HEADER_LEN ||
    svixTimestamp.length > MAX_SIGNATURE_HEADER_LEN ||
    svixSignature.length > MAX_SIGNATURE_HEADER_LEN
  ) {
    return false;
  }
  const trimmedTimestamp = svixTimestamp.trim();
  if (!STRICT_UNIX_TS_RE.test(trimmedTimestamp)) {
    return false;
  }
  const ts = Number.parseInt(trimmedTimestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSecs - ts) > SVIX_REPLAY_WINDOW_SECS) {
    return false;
  }

  const trimmedSig = svixSignature.trim();
  if (!trimmedSig) {
    return false;
  }
  const parts = trimmedSig.split(/\s+/);
  if (parts.length > MAX_SIGNATURE_TOKENS) {
    return false;
  }
  const v1Sigs: string[] = [];
  for (const part of parts) {
    const comma = part.indexOf(",");
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const sig = part.slice(comma + 1);
    if (version === "v1" && sig) {
      v1Sigs.push(sig);
    }
  }
  if (v1Sigs.length === 0) {
    return false;
  }

  const keyB64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const keyBytes = decodeBase64(keyB64);
  if (!keyBytes || keyBytes.length === 0) {
    return false;
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signedPayload = encoder.encode(`${svixId}.${trimmedTimestamp}.${rawBody}`);
  const macBuf = await crypto.subtle.sign("HMAC", cryptoKey, signedPayload);
  const expectedB64 = encodeBase64(new Uint8Array(macBuf));

  for (const sig of v1Sigs) {
    if (await timingSafeEqualStr(sig, expectedB64)) {
      return true;
    }
  }
  return false;
}

export async function verifyStripeWebhookSignature(
  secret: string,
  sigHeader: string,
  rawBody: string,
  nowSecs: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!secret || !sigHeader || sigHeader.length > MAX_SIGNATURE_HEADER_LEN) {
    return false;
  }
  const parts = sigHeader.split(",");
  if (parts.length > MAX_SIGNATURE_TOKENS + 1) {
    return false;
  }
  let timestamp = "";
  let sawTimestamp = false;
  const v1Sigs: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t") {
      if (sawTimestamp) return false;
      sawTimestamp = true;
      timestamp = v;
    } else if (k === "v1" && v) {
      v1Sigs.push(v);
    }
  }
  if (!STRICT_UNIX_TS_RE.test(timestamp)) {
    return false;
  }
  const ts = Number.parseInt(timestamp, 10);
  if (
    !Number.isFinite(ts) ||
    Math.abs(nowSecs - ts) > SVIX_REPLAY_WINDOW_SECS ||
    v1Sigs.length === 0 ||
    v1Sigs.length > MAX_SIGNATURE_TOKENS
  ) {
    return false;
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret.trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const macBuf = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(`${timestamp}.${rawBody}`));
  const expectedHex = Array.from(new Uint8Array(macBuf), (b) => b.toString(16).padStart(2, "0")).join("");
  for (const candidate of v1Sigs) {
    if (await timingSafeEqualStr(candidate.toLowerCase(), expectedHex)) {
      return true;
    }
  }
  return false;
}
