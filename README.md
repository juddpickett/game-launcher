# Game Launchpad

One page with an icon per game. The Live tab opens each game's live site, and the Test tab opens its newest test deploy, with the build number under the icon.

Files: index.html (the page) and games.json (the list it reads).
Netlify site: game-launchpad-pickett (site id a746b999-aebf-466c-8a33-91bba2f83b9a). Deploy it as a draft only, never with --prod.
Launcher link: https://launchpad--game-launchpad-pickett.netlify.app
(Opens only when signed in to Netlify. Netlify may delete a draft that hasn't been redeployed for 30 days; any redeploy keeps it.)

First deploy, from the repo folder:

    netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir . --alias launchpad

## Add to your Grok publish routine

After every Netlify deploy of a game, also update the launcher:

1. In your game-launcher clone, run: git pull
2. Open games.json. Find the entry whose "site" is the Netlify site you just deployed. If there is none, add one:
   { "id": "", "name": "<Game name>", "site": "<site>", "liveUrl": "https://<site>.netlify.app/", "testUrl": null, "testBuild": null, "testDate": null }
3. If it was a test (draft) deploy: set "testUrl" to the draft URL the deploy printed (the "Website draft URL"), "testBuild" to the build number you just deployed, and "testDate" to today's date as YYYY-MM-DD.
   If it was a production deploy: leave the test fields as they are.
4. Set the top-level "updated" to today's date. Keep the file valid JSON.
5. Commit and push: git commit -am "Launcher: <game> <build>" && git push
6. Redeploy the launcher as a draft, never with --prod:
   netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir . --alias launchpad
7. Report the launcher link: https://launchpad--game-launchpad-pickett.netlify.app

## Production password (v1.2, extended in v1.3 and v1.4)

When the site is published to production, an Edge Function asks for a password. Previews and the launchpad draft stay open (they already require a Netlify login), unless the preview test switch is on. The share image and favicon stay public so a text-message preview can load.

Before deploying from a fresh clone, run `npm ci` once (the gate uses `@netlify/blobs`). Tests: `npm test`.

### What v1.3 adds
- **Slowed wrong guesses.** After 5 wrong tries from one connection in 15 minutes, each try has to wait (30 s, then doubling, never more than 15 min). Every wrong try also waits 1 s. Counts live in this site's Netlify Blobs store `gate`, keyed by a hash of the IP (never the raw IP). If Blobs can't be read, every try waits 2 s and the password is still checked.
- **Sign out.** A Sign out link under the games, and `/logout`.
- **Sign everyone out.** The launcher cookie carries a key version. The current version lives in Blobs (store `gate`, key `key-version`, default 1) and is served at `/gate/version` (public, only a number, cached by Netlify's CDN for 5 minutes). To sign everyone out of the launcher and every gated game, raise it by one, no deploy needed:

      NETLIFY_SITE_ID=a746b999-aebf-466c-8a33-91bba2f83b9a netlify blobs:get gate key-version
      NETLIFY_SITE_ID=a746b999-aebf-466c-8a33-91bba2f83b9a netlify blobs:set gate key-version 2

  It takes effect on each person's next page open (games: within about 5 minutes, because of the cache).
- **Preview test switch.** `GATE_TEST_ON_PREVIEW=1`, set for deploy previews and branch deploys only, turns the gate on for a draft. Previews use the store `gate-preview`, so testing never touches the live key version.
- The cookie format changed, so everyone signs in once after the v1.3 publish.

### What v1.4 adds
- **`/go?game=<site>`** signs a pass good for 60 seconds and for that one game, then opens it. It only goes to game sites listed in games.json (`site` plus a matching `liveUrl`). On a draft without the test switch, `/go` just opens the game.
- **Live-tab icons go through `/go`.** Test-tab icons still open the preview directly.
- **`/gate/crypto-check`** (public) says whether this runtime signs with Ed25519. Check it on the first v1.4 draft. If `ed25519` is false, make the keys with `--alg p256`; no code change.
- **Key setup script:** `scripts/gate-keys.mjs` makes keys on your computer and writes them straight to Netlify with the Netlify CLI. It never prints a key. See the top of the file.
- **Master copy of the game gate:** `netlify/lib/gate-core.js`, `netlify/lib/gate-game.js` and `game-gate/` (edge function template and an example config). Each game carries a copy; the `// gate vX.Y` line shows which. `npm test` runs the master tests.

### Netlify settings (names only; values never go in this repo or a chat)

| Setting | Site | Context | What |
|---|---|---|---|
| `LAUNCHPAD_PASSWORD` | launcher | production | the shared password (already set) |
| `GATE_SIGNING_KEY` | launcher | production | private key for launcher passes (v1.4), from `gate-keys.mjs pair --context production` |
| `GATE_TEST_ON_PREVIEW` | launcher | deploy-preview, branch-deploy | `1` to test the gate on a draft |
| `LAUNCHPAD_PASSWORD` (test value) | launcher | deploy-preview, branch-deploy | a test password, different from the live one |
| `GATE_SIGNING_KEY` (test key) | launcher | deploy-preview, branch-deploy | from `gate-keys.mjs pair --context preview` |

After changing a setting, deploy again (a free draft for preview settings) so the function picks it up. If `LAUNCHPAD_PASSWORD` is missing on production, the gate stays closed.
