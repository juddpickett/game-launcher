// gate v3.0 (launcher v2.0): one site for the launcher and every game.
// Games live in folders (/word-duel/, /liquid-sort/, ...) on the launcher's own site, so the launcher
// cookie opens all of them: one password, no /go hand-off, no gate code in the game repos.
// This file adds what the games' own gates used to do:
//  - POST /<game>/gate/room-pass?room=CODE  (signed in)  -> a room pass for that game and room (6-hour cap)
//  - /<game>/...?rp=<room pass>                         -> a room cookie for that one room, pass stripped
//  - room cookie: that game's room page, the files in that game's folder, and its /api calls. Nothing else.
// Settings (Netlify, never in this repo): ROOM_KEY (16+ characters) for online invites.
// No secrets live in this file.
import {
  ROOM_PASS_SEC, hmacSign, hmacVerify, parseCookies, setCookie, clearCookie, pathWithout, escapeHtml
} from "./gate-core.js";

export const ROOM_COOKIE = "__Host-room";
const ROOM_PASS_LABEL = "arcade-room-pass";
const ROOM_COOKIE_LABEL = "arcade-room-cookie";
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

// arcade.json -> { slug: { slug, name, rooms, roomRe } }. Bad entries are skipped, never trusted.
export function arcadeGames(data) {
  const out = {};
  const list = data && Array.isArray(data.games) ? data.games : [];
  for (const g of list) {
    if (!g || typeof g.slug !== "string" || !SLUG_RE.test(g.slug)) continue;
    if (g.slug === "gate" || g.slug === "go" || g.slug === "logout" || g.slug === "img") continue; // launcher paths
    let roomRe = null;
    try { roomRe = new RegExp(String(g.roomRe || "^$")); } catch (e) { roomRe = null; }
    out[g.slug] = { slug: g.slug, name: String(g.name || g.slug), live: g.live === true, rooms: g.rooms === true && !!roomRe, roomRe: roomRe || /^$/ };
  }
  return out;
}

// "live": false games stay closed on the live site (drafts keep them, for testing).
//
// "/word-duel/js/app.js" -> { game, sub: "/js/app.js" }; "/word-duel" -> { game, sub: "", bare: true }
export function gameForPath(games, pathname) {
  const m = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname || "");
  if (!m || !games || !Object.prototype.hasOwnProperty.call(games, m[1])) return null;
  return { game: games[m[1]], sub: m[2] || "", bare: !m[2] };
}

// ---------- room passes and room cookies ----------
export async function makeRoomPass(roomKey, slug, room, nowS) {
  return hmacSign(roomKey, ROOM_PASS_LABEL, { g: slug, r: room, exp: nowS + ROOM_PASS_SEC });
}

export async function readRoomPass(roomKey, token, game, nowS) {
  if (!roomKey || !token) return null;
  const b = await hmacVerify(roomKey, ROOM_PASS_LABEL, token);
  if (!b || b.g !== game.slug || typeof b.r !== "string" || !game.roomRe.test(b.r) || !Number.isInteger(b.exp)) return null;
  if (b.exp <= nowS || b.exp - nowS > ROOM_PASS_SEC + 60) return null;
  return b;
}

export async function makeRoomCookie(roomKey, slug, room, exp) {
  return hmacSign(roomKey, ROOM_COOKIE_LABEL, { g: slug, r: room, exp });
}

export async function readRoomCookie(roomKey, value, games, nowS) {
  if (!roomKey || !value) return null;
  const b = await hmacVerify(roomKey, ROOM_COOKIE_LABEL, value);
  if (!b || typeof b.g !== "string" || !Object.prototype.hasOwnProperty.call(games, b.g)) return null;
  const game = games[b.g];
  if (!game.rooms || typeof b.r !== "string" || !game.roomRe.test(b.r) || !Number.isInteger(b.exp) || b.exp <= nowS) return null;
  return b;
}

// What a room guest may open: the game's room page (with no other room in the link), the files in the
// game's folder (not other pages), and the game's /api calls.
export function roomGuestMay(room, hit, url, page) {
  if (!room || !hit || room.g !== hit.game.slug) return false;
  const sub = hit.sub;
  if (page) {
    if (sub !== "/" && sub !== "/index.html") return false;
    const linkRoom = (url.searchParams.get("room") || url.searchParams.get("race") || "").toUpperCase();
    return !linkRoom || linkRoom === room.r;
  }
  if (/\.html?$/i.test(sub)) return false;
  return true;
}

// ---------- responses ----------
function shell(title, inner) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center;
  background: #1a2230; color: #f3f5f9; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; padding: 24px 16px; box-sizing: border-box; text-align: center; }
h1 { font-size: 22px; margin: 0 0 10px; } p { color: #a5afc2; max-width: 32ch; margin: 0 0 14px; } a { color: #8fd3ff; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${inner}
</body>
</html>`;
}

function htmlRes(body, status, cookies) {
  const h = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies || []) h.append("set-cookie", c);
  return new Response(body, { status: status || 200, headers: h });
}

// A game not yet marked live in arcade.json: closed on the live site for everyone, signed in or not.
export function notLivePage(game) {
  return htmlRes(shell(game.name, "<p>This game isn&#39;t open yet.</p><p><a href=\"/\">Back to the launcher</a></p>"), 404);
}

export function askHostPage(game) {
  return htmlRes(shell(game.name, "<p>This invite link doesn&#39;t work anymore. Ask the host for a new link.</p>"), 403);
}

export function jsonRes(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export function textRes(msg, status) {
  return new Response(msg, { status: status || 401, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export function redirectRes(location, cookies) {
  const h = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies || []) h.append("set-cookie", c);
  return new Response(null, { status: 303, headers: h });
}

// Let a game file through. Same cache rule as gate v2.1: versioned files (?v=...) may stay in the player's
// own browser; everything else is "private, no-cache", so no shared cache keeps a copy and the gate sees
// every load (a cheap 304 when nothing changed).
export async function passGameFile(next, url, page, cookies) {
  const res = await next();
  const out = new Response(res.body, res);
  if (page) out.headers.set("referrer-policy", "same-origin");
  if (!page && url.searchParams.has("v") && res.status === 200) out.headers.set("cache-control", "private, max-age=31536000, immutable");
  else out.headers.set("cache-control", "private, no-cache");
  out.headers.delete("expires");
  out.headers.delete("cdn-cache-control");
  out.headers.delete("netlify-cdn-cache-control");
  for (const c of cookies || []) out.headers.append("set-cookie", c);
  return out;
}

// Signed in at the launcher: issue room passes, let everything else in the game's folder through.
export async function signedInGame(request, url, hit, page, deps, nowS) {
  if (hit.sub === "/gate/room-pass") {
    if (!hit.game.rooms) return jsonRes({ error: "no online rooms" }, 404);
    if (request.method !== "POST") return jsonRes({ error: "use POST" }, 405);
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return jsonRes({ error: "wrong origin" }, 403);
    const room = (url.searchParams.get("room") || "").toUpperCase();
    if (!hit.game.roomRe.test(room)) return jsonRes({ error: "bad room" }, 400);
    const rk = deps.env("ROOM_KEY");
    if (!rk) return jsonRes({ error: "invites aren't set up" }, 503);
    return jsonRes({ rp: await makeRoomPass(rk, hit.game.slug, room, nowS), exp: nowS + ROOM_PASS_SEC });
  }
  if (hit.sub.indexOf("/api/") === 0) return undefined; // the game's function answers with its own headers
  return passGameFile(deps.next, url, page);
}

// Not signed in at the launcher, on a game path. Returns a Response, or null to fall through to the
// launcher's sign-in page.
export async function guestGame(request, url, hit, page, deps, nowS) {
  const game = hit.game;
  const rk = game.rooms ? deps.env("ROOM_KEY") : "";
  // 1. Invite link: room pass -> room cookie.
  if (game.rooms && url.searchParams.has("rp")) {
    const rp = await readRoomPass(rk, url.searchParams.get("rp"), game, nowS);
    const linkRoom = (url.searchParams.get("room") || url.searchParams.get("race") || "").toUpperCase();
    if (!rp || (linkRoom && linkRoom !== rp.r)) return askHostPage(game);
    const cookie = await makeRoomCookie(rk, game.slug, rp.r, rp.exp);
    return redirectRes(pathWithout(url, ["rp"]), [setCookie(ROOM_COOKIE, cookie, rp.exp - nowS)]);
  }
  if (hit.sub === "/gate/room-pass") return jsonRes({ error: "sign in at the launcher" }, 401);
  // 2. A room guest.
  const room = await readRoomCookie(rk, parseCookies(request.headers.get("cookie"))[ROOM_COOKIE], { [game.slug]: game }, nowS);
  if (room) {
    if (roomGuestMay(room, hit, url, page)) return hit.sub.indexOf("/api/") === 0 ? deps.next() : passGameFile(deps.next, url, page);
    return page ? askHostPage(game) : textRes("Ask the host for a new link.", 403);
  }
  // 3. Nobody: pages get the launcher sign-in (null); calls and files get a plain 401.
  if (page) return null;
  return textRes("Sign in at the launcher.", 401);
}

export function clearRoomCookie() {
  return clearCookie(ROOM_COOKIE);
}
