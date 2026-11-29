# Game gate (gate v2.0), master copy

Each live game carries a copy of these files. The `// gate vX.Y` first line shows which copy a game has; checklist step 1 compares it with this repo.

| File in this repo | Copy to, in the game repo |
|---|---|
| `netlify/lib/gate-core.js` | `netlify/lib/gate-core.js` (exact copy) |
| `netlify/lib/gate-game.js` | `netlify/lib/gate-game.js` (exact copy) |
| `game-gate/edge-function.js` | `netlify/edge-functions/gate.js` (fix `excludedPath` to match the game's public files) |
| `game-gate/gate-config.example.js` | `netlify/lib/gate-config.js` (fill in for the game) |
| `tests/game-gate.test.js` | the game's tests, pointed at its own config |
| (new file) | `netlify/lib/package.json` with `{ "type": "module" }`, when the game's own package.json isn't ESM, so Node reads the gate files as modules |

Every gated game needs these Netlify settings (names only, never values in a repo or a chat):

| Setting | Context | How to make it |
|---|---|---|
| `GATE_PUBLIC_KEY` | production | `node scripts/gate-keys.mjs pair --context production --launcher <launcher id> --games <ids>` (from this repo) |
| `GATE_COOKIE_KEY` | production | `node scripts/gate-keys.mjs secret --name GATE_COOKIE_KEY --context production --site <game id>` |
| `ROOM_KEY` (online games) | production | `node scripts/gate-keys.mjs secret --name ROOM_KEY --context production --site <game id>` |
| the same three, test values | preview | the same commands with `--context preview` |
| `GATE_TEST_ON_PREVIEW` = `1` | preview | turns the gate on for a draft |
| `GATE_LAUNCHER_URL` | preview | the launcher draft address, for example `https://launchpad--game-launchpad-pickett.netlify.app` |
| `GATE_TEST_KEY_VERSION` | preview | `1`. The game can't reach a launcher draft (it sits behind Netlify's sign-in), so this stands in for `/gate/version` on previews. Set it to `2` to test "old key version turned away". Ignored on the live site. |
