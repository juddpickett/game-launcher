// gate v3.0 (launcher v2.0)
// One password gate for the whole site: the launcher at / and every game in its folder (arcade.json).
// Also: sign-out, slowed wrong guesses, /go launcher passes (for the old one-site-per-game addresses),
// room passes for online invites.
// Runs on the live site; on previews only when GATE_TEST_ON_PREVIEW=1 (a preview-only setting).
// Settings (Netlify, never in this repo): LAUNCHPAD_PASSWORD, GATE_SIGNING_KEY, ROOM_KEY.
import { getStore } from "@netlify/blobs";
import games from "../../games.json" with { type: "json" };
import arcadeList from "../../arcade.json" with { type: "json" };
import { handleLauncher, storeName, unsetPage } from "../lib/launcher.js";
import { arcadeGames } from "../lib/arcade.js";
import { readEnv } from "../lib/gate-core.js";

const arcade = arcadeGames(arcadeList);

export const config = {
  path: "/*",
  excludedPath: ["/img/og-image.png", "/favicon.svg", "/gate/version"],
  onError: "fail"
};

export default async (request, context) => {
  try {
    let store = null;
    try { store = getStore({ name: storeName(context), consistency: "strong" }); } catch (e) { store = null; }
    return await handleLauncher(request, context, {
      env: readEnv,
      store,
      games,
      arcade,
      next: () => context.next(),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ip: context && context.ip ? String(context.ip) : ""
    });
  } catch (e) {
    // Fail closed. Never log the request, body, password or keys.
    return unsetPage();
  }
};
