// gate v2.0
// Copy to <game repo>/netlify/edge-functions/gate.js. Keep excludedPath the same as publicPaths
// in netlify/lib/gate-config.js (plus "/api/*" for a game whose functions check cookies themselves).
// Settings (Netlify, never in the repo): GATE_PUBLIC_KEY, GATE_COOKIE_KEY, and ROOM_KEY for online games.
import { handleGame } from "../lib/gate-game.js";
import { readEnv } from "../lib/gate-core.js";
import cfg from "../lib/gate-config.js";

export const config = {
  path: "/*",
  excludedPath: ["/img/og-image.png", "/favicon.svg"],
  onError: "fail"
};

export default async (request, context) => {
  try {
    return await handleGame(request, context, cfg, {
      env: readEnv,
      now: () => Date.now(),
      fetch: (u, o) => fetch(u, o),
      next: () => context.next()
    });
  } catch (e) {
    // Fail closed. Never log cookies, passes or keys.
    return new Response("This game isn't open right now.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
    });
  }
};
