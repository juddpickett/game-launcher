// gate v3.0: the function-side check for a game's /api calls on the single site.
// The edge gate already checked the request; the game's function checks again (as it did on its own site),
// with the launcher cookie or a room cookie for that game. Runs in Node (Netlify Functions).
import { gateActive, parseCookies, nowSec } from "./gate-core.js";
import { COOKIE_NAME, readLauncherCookie } from "./auth.js";
import { ROOM_COOKIE, readRoomCookie } from "./arcade.js";

export async function arcadeFunctionAllowed(request, context, game, env, nowMs) {
  if (!gateActive(context, env)) return true;
  const password = env("LAUNCHPAD_PASSWORD");
  if (!password || !game) return false;
  const now = nowSec(typeof nowMs === "number" ? nowMs : Date.now());
  const cookies = parseCookies(request.headers.get("cookie"));
  if (await readLauncherCookie(cookies[COOKIE_NAME], password, now)) return true;
  const rk = game.rooms ? env("ROOM_KEY") : "";
  return !!(rk && await readRoomCookie(rk, cookies[ROOM_COOKIE], { [game.slug]: game }, now));
}
