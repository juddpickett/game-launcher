# Game Launchpad

One page with an icon per game. Since v2.0 the launcher and **every game live on one Netlify site**
(game-launchpad-pickett, site id a746b999-aebf-466c-8a33-91bba2f83b9a): the launcher at `/`, each game in its own
folder (`/word-duel/`, `/liquid-sort-bible/`, ...). One password opens everything, and **one production deploy (15
credits) publishes the launcher and all the games together.** The Live tab opens each game's folder, with its version
under the icon; the Test tab opens each game's folder on the newest test build
(https://latest--game-launchpad-pickett.netlify.app, which the PR watcher rebuilds for each new launcher PR).

Files: index.html (the page), games.json (the icons), arcade.json (which games go on the site, from which repo and
branch), scripts/build-arcade.mjs (collects the games into build/).

## Publish routine (Grok)

Game repos: merge to main as usual. **Don't deploy the games' own Netlify sites any more**; their old addresses stay
as they are. The build takes each game's `main` (the `ref` in arcade.json), so a game's open PR isn't included until
it's merged.

**Which games are live** is set in arcade.json: `"live": true` or `false`. Today 21 of 23 are live (Sprocket, Sprocket 3D, 2-by-2, Word
Duel, Daily Duel, Scroll Road, Mini Mischief, Reversal, Reversal Gold, Reversal Daily, Liquid Sort, Liquid Sort Bible, Parables, Let
There Be Rows in `/falling-tablets/`, Verse Race, Bible 9s, Casting Lots in `/casting-lots/`, Larder Ladder in `/larder-ladder/`, Moto Racer in `/moto-racer-eb/`, Moto Racer: Helmet Cam in `/moto-racer-fp/`, Shovel Guy in `/shovel-guy/`). Two are `false`: Gearfall in `/gearfall/`
(test only until its v1.0.0) and Bible Snaps in `/bible-snaps/` (test only, added in 2.2.10). Parables is one game with eight levels (Sower, Lost Sheep, Lost Coin, Prodigal Son, Good Samaritan, Wise and Foolish Builders, Talents, Ten Bridesmaids) in `/parables/`; a
new parables level needs its folder added to Parables' `include` in arcade.json, or the build stops on the link to it.
A `false` game is still built and opens on drafts (so you can test it there), but the
**live site refuses it**, signed in or not, even though its files are deployed. On the launcher it shows "not live
yet". To put a game live: set `"live": true`, commit, build, publish.

1. In your game-launcher clone: `git pull`, then `npm ci` (first time, or when package-lock.json changes).
2. Build: `node scripts/build-arcade.mjs` (clones each game's branch from arcade.json), or
   `node scripts/build-arcade.mjs --src ~/code` to use your existing clones (it **stops** if a clone isn't on the
   right branch or has uncommitted changes, so a publish always matches a commit; `--allow-dirty` builds it anyway,
   for a draft only). It lists each game as LIVE or draft only, and must end with **BUILD OK**. If it says **STOPPED**, nothing is
   deployed: it lists what to fix (a missing file, a fix in arcade.json that no longer matches a game's code, or an
   address that starts at the site root).
3. Free test (a draft, no credits):

       cd build
       netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir site --alias arcade

   Test at https://arcade--game-launchpad-pickett.netlify.app (with the preview test switch on, it asks for the test
   password, exactly like live). Check what changed; play each changed game from its icon.
4. Publish everything (the **only** step that costs credits, 15):

       netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir site --prod

5. Something wrong after publishing? Roll back to the previous deploy in Netlify (Deploys → the older deploy →
   Publish deploy). Rollbacks are free.

Batch: merge several games' changes, then build and publish once. A production deploy costs the same 15 credits for one
game or eleven.

### One-time setup for the single site
- **Room key** (online invites without the password): on the launcher site, from this folder:

      node scripts/gate-keys.mjs secret --name ROOM_KEY --context production --site a746b999-aebf-466c-8a33-91bba2f83b9a
      node scripts/gate-keys.mjs secret --name ROOM_KEY --context preview --site a746b999-aebf-466c-8a33-91bba2f83b9a

- **Reversal's player tallies** live on Reversal's old site. Copy them once (copies, never deletes, no deploy):

      node scripts/move-blobs.mjs --store othello-tallies --from 9eb09161-74a0-4676-8040-92aee705bb0e --dry-run
      node scripts/move-blobs.mjs --store othello-tallies --from 9eb09161-74a0-4676-8040-92aee705bb0e

  Do this just before the first production publish (tallies recorded on the old site after the copy stay there).
- **Old game sites:** lock their production deploys (Site configuration → Build & deploy → Stop auto publishing) so
  nothing publishes there by accident. They keep working through `/go` until you retire them.

## Test launcher (`latest`)

The PR watcher rebuilds https://latest--game-launchpad-pickett.netlify.app with the scripts in `watch/`. That folder is the copy that gets reviewed. The copy installed at `/workspace/gitguy/` on the gitguy computer should match it. `watch/build-latest.sh` does not deploy that draft if a game that belongs on the launcher was skipped, is missing from the built site, or has neither a version nor a commit. The `latest` alias stays on the previous deploy, and the output names the game and the reason.

### Adding a game
Add it to arcade.json (folder name, repo, branch, the folder that gets published or the files to include, room-code
shape if it has online rooms) and to games.json with `"path": "/<folder>/"`. Run the build: it tells you about any
address the game uses that starts at the site root. Game code should use relative addresses (`api/x`, `gate/room-pass`,
`js/app.js`), which work both on its own site and in a folder.

### Things to know
- **Saved progress** is kept per web address, so progress saved on a game's old address doesn't carry over to its folder.
- Games share one address, so their saved-data keys must differ. They do today (checked for v2.0). Reversal Gold v0.2.3
  already uses `rg-` keys, so arcade.json no longer renames its save.
- Online invite links point to the game's folder (`/liquid-sort/?race=...&rp=...`); old invite links to the old sites
  keep working there.

## Favorites (v2.1)

On the Live tab each icon has a star. Tapping it pins that game to a **Favorites** row at the top (up to 4, in the order
they were starred); tapping a gold star unpins it. With 4 pinned, a 5th star changes nothing and the page says
"You can pin 4 favorites. Tap a gold star to unpin one first." Favorites are kept in the browser's localStorage
(`launchpad-favorites`), so they are per device and per address (the live site and a draft each keep their own), and
nothing is sent anywhere. A game removed from games.json drops out of the list. The Test tab has no stars and keeps
the plain order. The Live/Test switch sits at the bottom of the page, above Sign out.

## Production password (v1.2, extended in v1.3, v1.4 and v2.0)

When the site is published to production, an Edge Function asks for a password. Previews and the launchpad draft stay open (they already require a Netlify login), unless the preview test switch is on. The share image and favicon stay public so a text-message preview can load.

Before deploying from a fresh clone, run `npm ci` once (the gate uses `@netlify/blobs`). Tests: `npm test`. GitHub runs the same tests on every pull request and on main (check **tests**, `.github/workflows/tests.yml`); merge only when it's green. It never deploys.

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

### What v2.0 adds (gate v3.0)
- **Games in folders on this site** (arcade.json). The launcher cookie opens every game; `/<game>` moves to `/<game>/`.
- **Room passes per game:** `POST /<game>/gate/room-pass?room=CODE` (signed in) gives a 6-hour pass for that game and
  room; `?rp=` on the invite link turns into a room cookie that opens only that game's room page, its files and its
  `/api`. Needs `ROOM_KEY` (see setup above).
- **Game files** get `cache-control: private, no-cache` (versioned `?v=` files: a year, private), as in gate v2.1.
- **Games' functions** (Word Duel, Reversal, Reversal Gold) answer at `/<game>/api/...` and check the launcher cookie
  or a room cookie for that game.
- `/logout` also clears the room cookie. A key-version bump signs everyone out of every game at once.
- `/go` stays for games still on their own sites.

| Setting | Site | Context | What |
|---|---|---|---|
| `ROOM_KEY` | launcher | production | room passes for online invites (v2.0) |
| `ROOM_KEY` (test value) | launcher | deploy-preview, branch-deploy | the same, for drafts |

