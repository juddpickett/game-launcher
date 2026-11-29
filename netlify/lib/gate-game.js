// gate v2.0
// Game gate logic. Master copy lives in the game-launcher repo (netlify/lib/gate-game.js);
// each game carries an exact copy plus its own gate-config.js. No secrets live in this file.
//
// What it does on a live game (or a preview with GATE_TEST_ON_PREVIEW=1):
//  - ?lp=<launcher pass>  -> checks it with GATE_PUBLIC_KEY, sets this game's own 30-day cookie, strips the pass
//  - ?rp=<room pass>      -> (online games) sets a room cookie for that room only, strips the pass
//  - game cookie          -> everything is open; on page opens the key version is re-checked every few minutes
//  - room cookie          -> only the game page, the files it loads, and the room's calls
//  - nothing              -> page opens get a small page with the game's share tags that sends you to the launcher
import {
  SIGN_IN_SEC, RECHECK_SEC, GRACE_SEC, ROOM_PASS_SEC,
  hmacSign, hmacVerify, verifyPass, passProblem,
  parseCookies, setCookie, clearCookie, isPageRequest, safePath, pathWithout,
  escapeHtml, gateActive, isProductionContext, nowSec
} from "./gate-core.js";

export const GAME_COOKIE = "__Host-gate";
export const ROOM_COOKIE = "__Host-room";
const GAME_LABEL = "game-cookie";
const ROOM_PASS_LABEL = "room-pass";
const ROOM_COOKIE_LABEL = "room-cookie";

// ---------- cookies and passes ----------
export async function makeGameCookie(key, body) {
  return hmacSign(key, GAME_LABEL, { kv: body.kv, iat: body.iat, chk: body.chk });
}

export async function readGameCookie(key, value, nowS) {
  if (!value) return null;
  const b = await hmacVerify(key, GAME_LABEL, value);
  if (!b || !Number.isInteger(b.kv) || !Number.isInteger(b.iat) || !Number.isInteger(b.chk)) return null;
  if (b.iat > nowS + 60 || nowS - b.iat > SIGN_IN_SEC) return null;
  return b;
}

export async function makeRoomPass(roomKey, site, room, nowS) {
  return hmacSign(roomKey, ROOM_PASS_LABEL, { g: site, r: room, exp: nowS + ROOM_PASS_SEC });
}

export async function readRoomPass(roomKey, token, site, roomRe, nowS) {
  const b = await hmacVerify(roomKey, ROOM_PASS_LABEL, token);
  if (!b || b.g !== site || typeof b.r !== "string" || !roomRe.test(b.r) || !Number.isInteger(b.exp)) return null;
  if (b.exp <= nowS || b.exp - nowS > ROOM_PASS_SEC + 60) return null;
  return b;
}

async function makeRoomCookie(roomKey, room, exp) {
  return hmacSign(roomKey, ROOM_COOKIE_LABEL, { r: room, exp });
}

async function readRoomCookie(roomKey, value, roomRe, nowS) {
  if (!value || !roomKey) return null;
  const b = await hmacVerify(roomKey, ROOM_COOKIE_LABEL, value);
  if (!b || typeof b.r !== "string" || !roomRe.test(b.r) || !Number.isInteger(b.exp) || b.exp <= nowS) return null;
  return b;
}

// ---------- key version ----------
// Returns { ok: true, v } or { ok: false }. Called only on page opens and pass swaps.
export async function fetchKeyVersion(fetchFn, url) {
  try {
    const r = await fetchFn(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { ok: false };
    const j = await r.json();
    return Number.isInteger(j && j.v) && j.v >= 1 ? { ok: true, v: j.v } : { ok: false };
  } catch (e) {
    return { ok: false };
  }
}

// ---------- pages ----------
function shell(cfg, title, inner, extraHead) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
${cfg.shareTags || ""}
${extraHead || ""}
<style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center;
  background: #1a2230; color: #f3f5f9; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; padding: 24px 16px; box-sizing: border-box; text-align: center; }
h1 { font-size: 22px; margin: 0 0 10px; }
p { color: #a5afc2; max-width: 32ch; margin: 0 0 14px; }
a { color: #8fd3ff; }
</style>
</head>
<body>
<h1>${escapeHtml(cfg.name)}</h1>
${inner}
</body>
</html>`;
}

function htmlResponse(body, status, headers) {
  const h = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  if (headers) for (const [k, v] of headers) h.append(k, v);
  return new Response(body, { status: status || 200, headers: h });
}

function launcherGo(cfg, launcher, live, url, path) {
  const go = new URL(launcher + "/go");
  go.searchParams.set("game", cfg.site);
  go.searchParams.set("path", path);
  if (!live) go.searchParams.set("to", url.origin);
  return go.toString();
}

// No cookie: a tiny page with the game's share tags (so link previews work) that moves on to the launcher.
// Uses a meta refresh, not a script, so it works under the game's script rules.
function bouncePage(cfg, goUrl, headers) {
  const inner = '<p>Opening the launcher…</p><p><a href="' + escapeHtml(goUrl) + '">Open the launcher</a></p>';
  return htmlResponse(shell(cfg, cfg.name, inner, '<meta http-equiv="refresh" content="0;url=' + escapeHtml(goUrl) + '">'), 200, headers);
}

function expiredPage(cfg, goUrl) {
  return htmlResponse(shell(cfg, cfg.name, '<p>That link has expired.</p><p><a href="' + escapeHtml(goUrl) + '">Open it from the launcher</a></p>'), 403);
}

function askHostPage(cfg) {
  return htmlResponse(shell(cfg, cfg.name, "<p>This invite link doesn&#39;t work anymore. Ask the host for a new link.</p>"), 403);
}

function lockedPage(cfg) {
  return htmlResponse(shell(cfg, cfg.name, "<p>This game isn&#39;t open yet.</p>"), 503);
}

function signedOutPage(cfg, launcher) {
  return htmlResponse(
    shell(cfg, cfg.name, "<p>You&#39;re signed out of " + escapeHtml(cfg.name) + '.</p><p><a href="' + escapeHtml(launcher) + '/">Back to the launcher</a></p>'),
    200,
    [["set-cookie", clearCookie(GAME_COOKIE)], ["set-cookie", clearCookie(ROOM_COOKIE)]]
  );
}

function redirect(location, cookies) {
  const h = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies || []) h.append("set-cookie", c);
  return new Response(null, { status: 303, headers: h });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function text(msg, status) {
  return new Response(msg, { status: status || 401, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

// Let the file through, with headers that keep it out of shared caches.
// Versioned files (?v=...) may stay in the player's own browser for a year.
async function pass(next, url, page, cookies) {
  const res = await next();
  const out = new Response(res.body, res);
  if (page) {
    out.headers.set("cache-control", "private, no-cache");
    out.headers.set("referrer-policy", "no-referrer");
  } else if (url.searchParams.has("v") && res.status === 200) {
    out.headers.set("cache-control", "private, max-age=31536000, immutable");
  } else {
    const cc = res.headers.get("cache-control") || "";
    out.headers.set("cache-control", cc ? cc.replace(/\bpublic\b/g, "private").replace(/\bs-maxage=\d+,?\s*/g, "") : "private, no-cache");
    if (!/\bprivate\b/.test(out.headers.get("cache-control"))) out.headers.set("cache-control", "private, " + out.headers.get("cache-control"));
  }
  out.headers.delete("netlify-cdn-cache-control");
  for (const c of cookies || []) out.headers.append("set-cookie", c);
  return out;
}

// ---------- room calls (also used by Word Duel's /api function) ----------
export function isRoomPage(cfg, url) {
  return (cfg.roomPages || ["/", "/index.html"]).indexOf(url.pathname) !== -1;
}

// For a Netlify Function (not the edge gate): is this request allowed? Game cookie or room cookie.
export async function functionAllowed(request, context, cfg, env, nowMs) {
  if (!gateActive(context, env)) return true;
  const ck = env("GATE_COOKIE_KEY");
  if (!ck) return false;
  const now = nowSec(nowMs);
  const cookies = parseCookies(request.headers.get("cookie"));
  if (await readGameCookie(ck, cookies[GAME_COOKIE], now)) return true;
  const rk = cfg.rooms ? env("ROOM_KEY") : "";
  return !!(rk && await readRoomCookie(rk, cookies[ROOM_COOKIE], cfg.roomRe, now));
}

// ---------- main handler ----------
// deps: { env(name), now() -> ms, fetch, next() -> Promise<Response> }
export async function handleGame(request, context, cfg, deps) {
  const url = new URL(request.url);
  if (!gateActive(context, deps.env)) return undefined;
  if ((cfg.publicPaths || []).indexOf(url.pathname) !== -1) return undefined;

  const live = isProductionContext(context);
  const launcher = (!live && deps.env("GATE_LAUNCHER_URL")) || cfg.launcher;
  if (url.pathname === "/logout") return signedOutPage(cfg, launcher);

  const pub = deps.env("GATE_PUBLIC_KEY");
  const ck = deps.env("GATE_COOKIE_KEY");
  const rk = cfg.rooms ? deps.env("ROOM_KEY") : "";
  if (!pub || !ck || (cfg.rooms && !rk)) return lockedPage(cfg);

  const now = nowSec(deps.now());
  const page = isPageRequest(request);
  const versionNow = async () => {
    // On a preview, the launcher draft sits behind Netlify's sign-in, so the gate can't reach it.
    // GATE_TEST_KEY_VERSION (preview-only) stands in for it there. Ignored on the live site.
    if (!live && /^\d+$/.test(deps.env("GATE_TEST_KEY_VERSION") || "")) return { ok: true, v: parseInt(deps.env("GATE_TEST_KEY_VERSION"), 10) };
    return fetchKeyVersion(deps.fetch, launcher + "/gate/version");
  };
  const goUrl = (path) => launcherGo(cfg, launcher, live, url, safePath(path));

  // 1. Launcher pass -> game cookie.
  if (url.searchParams.has("lp")) {
    const cleanPath = pathWithout(url, ["lp"]);
    const p = await verifyPass(pub, url.searchParams.get("lp"));
    if (passProblem(p, cfg.site, now)) return expiredPage(cfg, goUrl(cleanPath));
    const v = await versionNow();
    if (v.ok && p.kv < v.v) return expiredPage(cfg, goUrl(cleanPath));
    const cookie = await makeGameCookie(ck, { kv: p.kv, iat: now, chk: now });
    return redirect(cleanPath, [setCookie(GAME_COOKIE, cookie, SIGN_IN_SEC)]);
  }

  // 2. Room pass -> room cookie (online games).
  if (cfg.rooms && url.searchParams.has("rp")) {
    const rp = await readRoomPass(rk, url.searchParams.get("rp"), cfg.site, cfg.roomRe, now);
    const linkRoom = (url.searchParams.get("room") || "").toUpperCase();
    if (!rp || (linkRoom && linkRoom !== rp.r)) return askHostPage(cfg);
    const cookie = await makeRoomCookie(rk, rp.r, rp.exp);
    return redirect(pathWithout(url, ["rp"]), [setCookie(ROOM_COOKIE, cookie, rp.exp - now)]);
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  const game = await readGameCookie(ck, cookies[GAME_COOKIE], now);

  // 3. Signed in through the launcher.
  if (game) {
    if (cfg.rooms && url.pathname === "/gate/room-pass") {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return json({ error: "wrong origin" }, 403);
      const room = (url.searchParams.get("room") || "").toUpperCase();
      if (!cfg.roomRe.test(room)) return json({ error: "bad room" }, 400);
      const rp = await makeRoomPass(rk, cfg.site, room, now);
      return json({ rp, exp: now + ROOM_PASS_SEC });
    }
    if (page && now - game.chk > RECHECK_SEC) {
      const v = await versionNow();
      if (v.ok) {
        if (game.kv < v.v) {
          // Everyone was signed out: drop this cookie and go back through the launcher.
          return bouncePage(cfg, goUrl(url.pathname + url.search), [["set-cookie", clearCookie(GAME_COOKIE)]]);
        }
        const fresh = await makeGameCookie(ck, { kv: game.kv, iat: game.iat, chk: now });
        return pass(deps.next, url, page, [setCookie(GAME_COOKIE, fresh, SIGN_IN_SEC - (now - game.iat))]);
      }
      if (now - game.chk > GRACE_SEC) {
        // The launcher can't be reached and the grace period is over: fail closed.
        return bouncePage(cfg, goUrl(url.pathname + url.search));
      }
    }
    return pass(deps.next, url, page);
  }

  // 4. Online guest with a room cookie: that room's page and the files it loads, nothing else.
  const room = cfg.rooms ? await readRoomCookie(rk, cookies[ROOM_COOKIE], cfg.roomRe, now) : null;
  if (room) {
    if (url.pathname === "/gate/room-pass") return json({ error: "sign in at the launcher" }, 403);
    if (page) {
      const linkRoom = (url.searchParams.get("room") || "").toUpperCase();
      if (!isRoomPage(cfg, url) || (linkRoom && linkRoom !== room.r)) return askHostPage(cfg);
      return pass(deps.next, url, page);
    }
    if (/\.html?$/i.test(url.pathname)) return text("Ask the host for a new link.", 403);
    return pass(deps.next, url, page);
  }

  // 5. Nobody.
  if (url.pathname === "/gate/room-pass") return json({ error: "sign in at the launcher" }, 401);
  if (page) {
    if (cfg.rooms && url.searchParams.has("room")) return askHostPage(cfg);
    return bouncePage(cfg, goUrl(url.pathname + url.search));
  }
  return text("Sign in at the launcher.", 401);
}
