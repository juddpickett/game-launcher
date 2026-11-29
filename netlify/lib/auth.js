// Launcher sign-in helpers (v1.3). No secrets live in this file.
// The launcher's own cookie is signed with the password itself, so changing the
// password signs everyone out of the launcher. It also carries the key version.
import { hmacSign, hmacVerify, timingSafeEqualBytes, SIGN_IN_SEC } from "./gate-core.js";

export const COOKIE_NAME = "__Host-launchpad";
export const MAX_AGE_SEC = SIGN_IN_SEC;
export const PUBLIC_PATHS = ["/img/og-image.png", "/favicon.svg", "/gate/version", "/gate/crypto-check"];
const COOKIE_LABEL = "launchpad-cookie-v2";
const PW_LABEL = "launchpad-password-check";

export function isPublicPath(pathname) {
  return PUBLIC_PATHS.indexOf(pathname) !== -1;
}

async function pwBytes(password) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(PW_LABEL)));
}

// Constant-time password check (both sides are hashed to the same length first).
export async function passwordsMatch(submitted, expected) {
  if (typeof submitted !== "string" || typeof expected !== "string") return false;
  if (submitted.length === 0 || expected.length === 0 || submitted.length > 512) return false;
  return timingSafeEqualBytes(await pwBytes(submitted), await pwBytes(expected));
}

// hmacSign needs a key of 16+ characters; prefix the password so short ones still work.
function passwordKey(password) {
  return "launchpad-v2:" + password;
}

// Cookie body: { kv, iat }. Valid for 30 days from sign-in. Holds no password.
export async function makeLauncherCookie(password, kv, iatSec) {
  return hmacSign(passwordKey(password), COOKIE_LABEL, { kv, iat: iatSec });
}

export async function readLauncherCookie(value, password, nowS) {
  if (!value || !password) return null;
  const body = await hmacVerify(passwordKey(password), COOKIE_LABEL, value);
  if (!body || !Number.isInteger(body.kv) || !Number.isInteger(body.iat)) return null;
  if (body.iat > nowS + 60 || nowS - body.iat > MAX_AGE_SEC) return null;
  return body;
}

// Wrong-guess record key: an HMAC of the IP, so the store never holds raw addresses.
export async function guessKey(password, ip) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(passwordKey(password)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("guess|" + (ip || "unknown"))));
  let hex = "";
  for (let i = 0; i < 16; i++) hex += sig[i].toString(16).padStart(2, "0");
  return "fails/" + hex;
}
