// Launcher gate logic (v1.3 + v1.4 + v2.0 single site: games in folders, see arcade.js). The edge function in netlify/edge-functions/gate.js
// is a thin wrapper around handleLauncher(); tests call it directly with fake inputs.
// No secrets live in this file: the password and keys come from Netlify settings.
import {
  COOKIE_NAME,
  MAX_AGE_SEC,
  isPublicPath,
  passwordsMatch,
  makeLauncherCookie,
  readLauncherCookie,
  guessKey
} from "./auth.js";
import {
  PASS_TTL_SEC,
  gateActive,
  isProductionContext,
  isPageRequest,
  parseCookies,
  setCookie,
  clearCookie,
  safePath,
  signPass,
  randomId,
  nowSec,
  cryptoSupport,
  escapeHtml
} from "./gate-core.js";
import { gameForPath, signedInGame, guestGame, redirectRes, clearRoomCookie, notLivePage } from "./arcade.js";

export const KEY_VERSION_KEY = "key-version";
export const FAIL_WINDOW_SEC = 15 * 60;   // wrong guesses older than this are forgotten
export const FREE_TRIES = 5;              // tries before the wait starts
export const FIRST_WAIT_SEC = 30;         // first wait, doubling each try after that
export const MAX_WAIT_SEC = 15 * 60;      // never more than this: slow down, never lock out
export const WRONG_DELAY_MS = 1000;       // every wrong guess waits this long
export const STORE_DOWN_DELAY_MS = 2000;  // if the store can't be read, every try waits this long

export function storeName(context) {
  return isProductionContext(context) ? "gate" : "gate-preview";
}

// ---------- games allowlist (from games.json, bundled with the launcher) ----------
export function allowedSites(games) {
  const out = {};
  const list = games && Array.isArray(games.games) ? games.games : [];
  for (const g of list) {
    if (!g || typeof g.site !== "string" || !/^[a-z0-9-]+$/.test(g.site)) continue;
    let host = "";
    try { host = new URL(g.liveUrl).host; } catch (e) { continue; }
    if (host === g.site + ".netlify.app") out[g.site] = { site: g.site, name: String(g.name || g.site) };
  }
  return out;
}

// Where /go may send someone. Live: only the game's own live address.
// Previews with the test switch: also that game's own preview addresses (xxx--site.netlify.app),
// which only the site owner can create.
export function destinationOrigin(site, to, live) {
  const own = "https://" + site + ".netlify.app";
  if (live || typeof to !== "string" || to === "") return own;
  const re = new RegExp("^https://[a-z0-9-]+--" + site.replace(/[-]/g, "\\-") + "\\.netlify\\.app$");
  return re.test(to) ? to : own;
}

// ---------- pages ----------
const OG_HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Game Launchpad</title>
<meta name="description" content="A private launchpad for live and test games.">
<meta name="theme-color" content="#1a2230">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Game Launchpad">
<meta property="og:title" content="Game Launchpad">
<meta property="og:description" content="A private launchpad for live and test games.">
<meta property="og:url" content="https://game-launchpad-pickett.netlify.app/">
<meta property="og:image" content="https://game-launchpad-pickett.netlify.app/img/og-image.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Game Launchpad: icons for Sprocket, 2-by-2, Word Duel, Scroll Road, Mini Mischief, Reversal, and Liquid Sort">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Game Launchpad">
<meta name="twitter:description" content="A private launchpad for live and test games.">
<meta name="twitter:image" content="https://game-launchpad-pickett.netlify.app/img/og-image.png">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root { color-scheme: dark; }
html, body { margin: 0; min-height: 100%; }
body {
  background: #1a2230; color: #f3f5f9;
  font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  min-height: 100vh; padding: 32px 16px; box-sizing: border-box;
}
h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; letter-spacing: .02em; color: #a5afc2; }
p { margin: 0 0 20px; color: #a5afc2; font-size: 15px; text-align: center; max-width: 28ch; }
form { display: flex; flex-direction: column; gap: 12px; width: min(320px, 100%); }
label { font-size: 13px; color: #a5afc2; }
input[type=password] {
  width: 100%; box-sizing: border-box; margin-top: 6px; border: 0; border-radius: 12px;
  padding: 12px 14px; background: #2a364b; color: #f3f5f9; font-size: 16px;
}
button {
  border: 0; border-radius: 99px; padding: 12px 26px; background: #3fb67a; color: #fff;
  font: 600 15px Inter, system-ui, sans-serif; cursor: pointer;
}
.err { color: #f0a24e; }
a { color: #8fd3ff; }
</style>`;


function page(bodyInner) {
  return `<!doctype html>
<html lang="en">
<head>
${OG_HEAD}
</head>
<body>
<h1>Game Launchpad</h1>
${bodyInner}
</body>
</html>`;
}

function html(bodyInner, status, extraHeaders) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer"
  });
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.append(k, v);
  return new Response(page(bodyInner), { status: status || 200, headers });
}

export function unsetPage() {
  return html("<p>Access isn&#39;t set up yet.</p>", 403);
}

function loginPage(action, note, extraHeaders) {
  const msg = note === "wrong"
    ? '<p class="err">That password didn&#39;t work.</p>'
    : note === "wait"
      ? '<p class="err">Too many tries. Wait a little, then try again.</p>'
      : note === "down"
        ? '<p class="err">Sign-in isn&#39;t working right now. Try again in a minute.</p>'
        : "<p>Enter the password to open the launcher.</p>";
  return html(
    msg +
      '<form method="post" action="' + escapeHtml(action) + '" autocomplete="off">' +
      '<label>Password <input type="password" name="password" required autofocus autocomplete="current-password"></label>' +
      '<button type="submit">Open</button>' +
      "</form>",
    note === "wait" ? 429 : 200,
    extraHeaders
  );
}

function signedOutPage() {
  const h = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  h.append("set-cookie", clearCookie(COOKIE_NAME));
  h.append("set-cookie", clearRoomCookie());
  return new Response(page('<p>You&#39;re signed out of the launcher.</p><p><a href="/">Sign in again</a></p>'), { status: 200, headers: h });
}

function messagePage(text, status) {
  return html("<p>" + escapeHtml(text) + '</p><p><a href="/">Back to the launcher</a></p>', status || 200);
}

function redirect(location, extraHeaders) {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.append(k, v);
  return new Response(null, { status: 303, headers });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

// ---------- key version (sign everyone out) ----------
export async function readKeyVersion(store) {
  if (!store) throw new Error("no store");
  const raw = await store.get(KEY_VERSION_KEY);
  if (raw === null || raw === undefined || raw === "") return 1;
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(n) || n < 1) throw new Error("bad key version");
  return n;
}

// ---------- wrong guesses ----------
async function readFails(store, key) {
  const raw = await store.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

export function nextFailRecord(rec, nowS) {
  const fresh = !rec || !Number.isInteger(rec.n) || nowS - (rec.last || 0) > FAIL_WINDOW_SEC;
  const n = fresh ? 1 : rec.n + 1;
  let until = 0;
  if (n >= FREE_TRIES) until = nowS + Math.min(FIRST_WAIT_SEC * Math.pow(2, n - FREE_TRIES), MAX_WAIT_SEC);
  return { n, last: nowS, until };
}

// ---------- /go ----------
async function go(url, deps, live, kv) {
  const sites = allowedSites(deps.games);
  const site = url.searchParams.get("game") || "";
  if (!Object.prototype.hasOwnProperty.call(sites, site)) return messagePage("That game isn't on the launcher.", 404);
  const origin = destinationOrigin(site, url.searchParams.get("to") || "", live);
  const path = safePath(url.searchParams.get("path") || "/");
  if (kv === null) {
    // Gate off (a preview without the test switch): just open the game.
    return redirect(origin + path);
  }
  const signingKey = deps.env("GATE_SIGNING_KEY");
  if (!signingKey) return messagePage("Game sign-in isn't set up yet.", 503);
  const now = nowSec(deps.now());
  const pass = await signPass(signingKey, { g: site, kv, iat: now, exp: now + PASS_TTL_SEC, jti: randomId(12) });
  const target = new URL(origin + path);
  target.searchParams.delete("lp");
  target.searchParams.set("lp", pass);
  return redirect(target.toString());
}

// ---------- main handler ----------
// deps: { env(name) -> string, store: { get, set, delete } | null, games, arcade, next(), now() -> ms, sleep(ms), ip }
// arcade: the games in folders on this site (arcadeGames(arcade.json)); next(): the static file (for headers).
// Returns a Response, or undefined to let the static file through.
export async function handleLauncher(request, context, deps) {
  const url = new URL(request.url);
  const active = gateActive(context, deps.env);
  const live = isProductionContext(context);
  const hit = gameForPath(deps.arcade, url.pathname);
  // "/word-duel" -> "/word-duel/" so the game's own (relative) file addresses work.
  if (hit && hit.bare) return redirectRes("/" + hit.game.slug + "/" + url.search);
  // A game not marked live in arcade.json: closed on the live site, even if its files were deployed.
  if (hit && !hit.game.live && live) return notLivePage(hit.game);

  if (!active) {
    if (url.pathname === "/go") return go(url, deps, live, null);
    return undefined;
  }
  if (isPublicPath(url.pathname) && url.pathname !== "/gate/crypto-check") return undefined;
  if (url.pathname === "/gate/crypto-check") return json(await cryptoSupport());
  if (url.pathname === "/logout") return signedOutPage();

  const password = deps.env("LAUNCHPAD_PASSWORD");
  if (!password) return unsetPage();

  const now = nowSec(deps.now());
  const here = safePath(url.pathname + url.search);
  const cookie = await readLauncherCookie(parseCookies(request.headers.get("cookie"))[COOKIE_NAME], password, now);

  if (cookie) {
    const needsVersion = url.pathname === "/go" || isPageRequest(request);
    let kv = cookie.kv;
    if (needsVersion) {
      let current = null;
      try { current = await readKeyVersion(deps.store); } catch (e) { current = null; }
      if (current !== null && cookie.kv < current) {
        // Signed out by a key version bump: ask for the password again.
        return loginPage(here, null, { "set-cookie": clearCookie(COOKIE_NAME) });
      }
      if (current !== null) kv = current;
    }
    if (url.pathname === "/go") return go(url, deps, live, kv);
    if (hit) return signedInGame(request, url, hit, isPageRequest(request), deps, now);
    return undefined;
  }

  // Not signed in, on a game's folder: invite links (room passes), room guests, or a plain 401 for calls.
  const loginPost = request.method === "POST" && (request.headers.get("content-type") || "").toLowerCase().indexOf("application/x-www-form-urlencoded") !== -1;
  if (hit && !loginPost) {
    const r = await guestGame(request, url, hit, isPageRequest(request), deps, now);
    if (r) return r;
  }

  if (request.method === "POST") {
    const type = (request.headers.get("content-type") || "").toLowerCase();
    if (type.indexOf("application/x-www-form-urlencoded") === -1) return loginPage(here, null);
    const form = await request.formData();
    const submitted = form.get("password");
    const submittedStr = typeof submitted === "string" ? submitted : "";

    const key = await guessKey(password, deps.ip);
    let rec = null;
    let storeOk = true;
    try { rec = await readFails(deps.store, key); } catch (e) { storeOk = false; }
    if (!storeOk) await deps.sleep(STORE_DOWN_DELAY_MS);
    else if (rec && Number.isInteger(rec.until) && rec.until > now) return loginPage(here, "wait");

    if (await passwordsMatch(submittedStr, password)) {
      let kv;
      try { kv = await readKeyVersion(deps.store); } catch (e) { return loginPage(here, "down"); }
      if (rec && storeOk) { try { await deps.store.delete(key); } catch (e) { /* best effort */ } }
      const token = await makeLauncherCookie(password, kv, now);
      return redirect(here, { "set-cookie": setCookie(COOKIE_NAME, token, MAX_AGE_SEC) });
    }

    let next = null;
    if (storeOk) {
      next = nextFailRecord(rec, now);
      try { await deps.store.set(key, JSON.stringify(next)); } catch (e) { /* keep going: the delay still applies */ }
    }
    await deps.sleep(WRONG_DELAY_MS);
    // The 5th wrong try still gets "didn't work"; the wait it starts refuses the 6th (5 free tries).
    return loginPage(here, next && next.n > FREE_TRIES && next.until > now ? "wait" : "wrong");
  }

  return loginPage(here, null);
}
