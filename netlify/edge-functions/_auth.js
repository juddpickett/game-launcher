// Shared helpers for the production password gate. No secrets live in this file.
export const COOKIE_NAME = "__Host-launchpad";
export const TOKEN_MESSAGE = "game-launchpad-auth-v1";
export const MAX_AGE_SEC = 60 * 60 * 24 * 30;
export const PUBLIC_PATHS = ["/img/og-image.png", "/favicon.svg"];

export function isProduction(context) {
  return context != null && context.deploy != null && context.deploy.context === "production";
}

export function isPublicPath(pathname) {
  return PUBLIC_PATHS.indexOf(pathname) !== -1;
}

export function timingSafeEqualBytes(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a[i] || 0) ^ (b[i] || 0);
  }
  return diff === 0;
}

export async function tokenBytes(password) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(TOKEN_MESSAGE));
  return new Uint8Array(sig);
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function passwordToken(password) {
  return bytesToHex(await tokenBytes(password));
}

export async function passwordsMatch(submitted, expected) {
  if (typeof submitted !== "string" || typeof expected !== "string") return false;
  if (submitted.length === 0 || expected.length === 0) return false;
  const a = await tokenBytes(submitted);
  const b = await tokenBytes(expected);
  return timingSafeEqualBytes(a, b);
}

export async function cookieMatches(cookieValue, expectedPassword) {
  if (typeof cookieValue !== "string" || typeof expectedPassword !== "string" || expectedPassword.length === 0) return false;
  const got = hexToBytes(cookieValue);
  if (!got) return false;
  const expected = await tokenBytes(expectedPassword);
  return timingSafeEqualBytes(got, expected);
}

export function cookieHeader(token) {
  return (
    COOKIE_NAME + "=" + token +
    "; Path=/; Max-Age=" + MAX_AGE_SEC +
    "; HttpOnly; Secure; SameSite=Lax"
  );
}
