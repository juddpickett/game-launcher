// gate v2.0
// Shared crypto and HTTP helpers for the launcher and every game gate.
// Master copy lives in the game-launcher repo (netlify/lib/gate-core.js).
// Games carry an exact copy; the "gate vX.Y" line above shows which copy a game has.
// No secrets live in this file. Works in Netlify Edge Functions (Deno) and Node 20+.

export const GATE_VERSION = "2.0";
export const DAY_SEC = 60 * 60 * 24;
export const SIGN_IN_DAYS = 30;
export const SIGN_IN_SEC = SIGN_IN_DAYS * DAY_SEC;
export const PASS_TTL_SEC = 60;            // launcher pass lifetime
export const PASS_MAX_TTL_SEC = 120;       // a pass claiming a longer life is refused
export const RECHECK_SEC = 5 * 60;         // re-check the key version on page opens after this long
export const GRACE_SEC = 15 * 60;          // keep a cookie this long while the launcher can't be reached
export const ROOM_PASS_SEC = 6 * 60 * 60;  // room passes and room cookies end at the 6-hour cap

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- encoding ----------
export function b64urlFromBytes(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function bytesFromB64url(s) {
  if (typeof s !== "string" || s.length === 0 || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const pad = s.length % 4 === 2 ? "==" : s.length % 4 === 3 ? "=" : s.length % 4 === 0 ? "" : null;
    if (pad === null) return null;
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (e) {
    return null;
  }
}

export function encodeJson(obj) {
  return b64urlFromBytes(enc.encode(JSON.stringify(obj)));
}

export function decodeJson(s) {
  const bytes = bytesFromB64url(s);
  if (!bytes) return null;
  try {
    const v = JSON.parse(dec.decode(bytes));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch (e) {
    return null;
  }
}

export function timingSafeEqualBytes(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

export function randomId(bytes) {
  const a = new Uint8Array(bytes || 12);
  crypto.getRandomValues(a);
  return b64urlFromBytes(a);
}

export function nowSec(nowMs) {
  return Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000);
}

// ---------- HMAC tokens: "<body>.<sig>" ----------
// The label keeps one key's tokens of one kind from being accepted as another kind.
async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function hmacBytes(secret, label, message) {
  const key = await hmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(label + "|" + message)));
}

export async function hmacSign(secret, label, payload) {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("key too short");
  const body = encodeJson(payload);
  return body + "." + b64urlFromBytes(await hmacBytes(secret, label, body));
}

export async function hmacVerify(secret, label, token) {
  if (typeof secret !== "string" || secret.length < 16) return null;
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const got = bytesFromB64url(parts[1]);
  if (!got) return null;
  const want = await hmacBytes(secret, label, parts[0]);
  if (!timingSafeEqualBytes(got, want)) return null;
  return decodeJson(parts[0]);
}

// ---------- launcher passes: signed with a private key, checked with the public key ----------
// Keys are JWK JSON strings. Ed25519 ("OKP"/"Ed25519") is the default; ECDSA P-256 is the fallback.
function algFor(jwk) {
  if (jwk && jwk.kty === "OKP" && jwk.crv === "Ed25519") {
    return { importAlg: { name: "Ed25519" }, signAlg: { name: "Ed25519" } };
  }
  if (jwk && jwk.kty === "EC" && jwk.crv === "P-256") {
    return { importAlg: { name: "ECDSA", namedCurve: "P-256" }, signAlg: { name: "ECDSA", hash: "SHA-256" } };
  }
  return null;
}

export function parseJwk(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  try {
    const jwk = JSON.parse(text);
    return algFor(jwk) ? jwk : null;
  } catch (e) {
    return null;
  }
}

function cleanJwk(jwk, isPrivate) {
  const out = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
  if (jwk.y) out.y = jwk.y;
  if (isPrivate) out.d = jwk.d;
  return out;
}

export async function signPass(privateJwkText, payload) {
  const jwk = parseJwk(privateJwkText);
  if (!jwk || !jwk.d) throw new Error("signing key missing or not a private key");
  const a = algFor(jwk);
  const key = await crypto.subtle.importKey("jwk", cleanJwk(jwk, true), a.importAlg, false, ["sign"]);
  const body = encodeJson(payload);
  const sig = new Uint8Array(await crypto.subtle.sign(a.signAlg, key, enc.encode("launchpad-pass|" + body)));
  return body + "." + b64urlFromBytes(sig);
}

export async function verifyPass(publicJwkText, token) {
  const jwk = parseJwk(publicJwkText);
  if (!jwk) return null;
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const sig = bytesFromB64url(parts[1]);
  if (!sig) return null;
  try {
    const a = algFor(jwk);
    const key = await crypto.subtle.importKey("jwk", cleanJwk(jwk, false), a.importAlg, false, ["verify"]);
    const ok = await crypto.subtle.verify(a.signAlg, key, sig, enc.encode("launchpad-pass|" + parts[0]));
    return ok ? decodeJson(parts[0]) : null;
  } catch (e) {
    return null;
  }
}

// A launcher pass for one game: { g, kv, iat, exp, jti }.
export function passProblem(pass, site, nowS) {
  if (!pass) return "bad";
  if (pass.g !== site) return "wrong-game";
  if (!Number.isInteger(pass.exp) || !Number.isInteger(pass.iat) || !Number.isInteger(pass.kv)) return "bad";
  if (pass.exp <= nowS) return "expired";
  if (pass.exp - nowS > PASS_MAX_TTL_SEC || pass.iat > nowS + 30) return "bad";
  return null;
}

// Which crypto the runtime supports (used by /gate/crypto-check on the launcher).
export async function cryptoSupport() {
  const out = { ed25519: false, p256: false };
  try {
    await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    out.ed25519 = true;
  } catch (e) { /* not supported */ }
  try {
    await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    out.p256 = true;
  } catch (e) { /* not supported */ }
  return out;
}

// ---------- HTTP helpers ----------
export function parseCookies(header) {
  const out = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (!(name in out)) out[name] = part.slice(i + 1).trim();
  }
  return out;
}

export function setCookie(name, value, maxAgeSec) {
  return name + "=" + value + "; Path=/; Max-Age=" + Math.max(0, Math.floor(maxAgeSec)) + "; HttpOnly; Secure; SameSite=Lax";
}

export function clearCookie(name) {
  return name + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
}

// A top-level page open (not a script, image, sound or fetch call).
export function isPageRequest(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") || "").toLowerCase().indexOf("text/html") !== -1;
}

// A same-site path to send someone back to. Anything else becomes "/".
export function safePath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 1500) return "/";
  if (p.charAt(0) !== "/" || p.charAt(1) === "/" || p.indexOf("\\") !== -1) return "/";
  if (/[\u0000-\u001f\u007f]/.test(p)) return "/";
  return p;
}

// The request's path and query with some query parameters removed.
export function pathWithout(url, names) {
  const u = new URL(url.toString());
  for (const n of names) u.searchParams.delete(n);
  const q = u.searchParams.toString();
  return u.pathname + (q ? "?" + q : "");
}

export function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function isTestSwitchOn(env) {
  return env("GATE_TEST_ON_PREVIEW") === "1";
}

export function isProductionContext(context) {
  return context != null && context.deploy != null && context.deploy.context === "production";
}

// The gate runs on the live site, and on previews only when the preview-only test switch is on.
export function gateActive(context, env) {
  return isProductionContext(context) || isTestSwitchOn(env);
}

export function readEnv(name) {
  try {
    if (typeof Netlify !== "undefined" && Netlify.env && typeof Netlify.env.get === "function") {
      const v = Netlify.env.get(name);
      if (typeof v === "string") return v;
    }
  } catch (e) { /* fall through */ }
  try {
    if (typeof process !== "undefined" && process.env && typeof process.env[name] === "string") return process.env[name];
  } catch (e) { /* not available */ }
  return "";
}
