// Single site (launcher v2.0, gate v3.0): games in folders behind the launcher's one password.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { COOKIE_NAME, makeLauncherCookie } from "../netlify/lib/auth.js";
import { handleLauncher } from "../netlify/lib/launcher.js";
import {
  arcadeGames, gameForPath, makeRoomPass, makeRoomCookie, readRoomCookie, ROOM_COOKIE
} from "../netlify/lib/arcade.js";
import { arcadeFunctionAllowed } from "../netlify/lib/arcade-fn.js";
import { nowSec, ROOM_PASS_SEC } from "../netlify/lib/gate-core.js";

const PW = "correct horse battery staple";
const RK = "room-key-for-tests-0123456789abcdef";
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const NOW = nowSec(T0);
const ORIGIN = "https://game-launchpad-pickett.netlify.app";
const games = JSON.parse(fs.readFileSync(new URL("../games.json", import.meta.url), "utf8"));
const arcadeJson = JSON.parse(fs.readFileSync(new URL("../arcade.json", import.meta.url), "utf8"));
const arcade = arcadeGames(arcadeJson);
const prod = { deploy: { context: "production" } };
const preview = { deploy: { context: "deploy-preview" } };

function deps(over) {
  const env = Object.assign({ LAUNCHPAD_PASSWORD: PW, ROOM_KEY: RK }, (over && over.env) || {});
  const store = new Map();
  return Object.assign({
    store: { async get(k) { return store.has(k) ? store.get(k) : null; }, async set(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } },
    games, arcade,
    next: async () => new Response("FILE", { status: 200, headers: { "cache-control": "public, max-age=0, must-revalidate", "content-type": "text/plain" } }),
    now: () => T0, sleep: async () => {}, ip: "203.0.113.9"
  }, over || {}, { env: (k) => env[k] || "" });
}

function req(path, opts) {
  opts = opts || {};
  const headers = new Headers(opts.headers || {});
  headers.set("sec-fetch-dest", opts.page === false ? "script" : "document");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const init = { method: opts.method || "GET", headers };
  if (opts.form) { headers.set("content-type", "application/x-www-form-urlencoded"); init.body = new URLSearchParams(opts.form).toString(); }
  return new Request(ORIGIN + path, init);
}
const signedIn = async () => COOKIE_NAME + "=" + (await makeLauncherCookie(PW, 1, NOW));
const roomCookie = async (slug, room) => ROOM_COOKIE + "=" + (await makeRoomCookie(RK, slug, room, NOW + 3600));
const run = (path, opts, over, ctx) => handleLauncher(req(path, opts), ctx || prod, deps(over));

// ---------- the list ----------
test("arcade.json: 23 games, unique folders, room codes that compile, none clash with launcher paths", () => {
  assert.equal(arcadeJson.games.length, 23);
  const slugs = arcadeJson.games.map((g) => g.slug);
  assert.equal(new Set(slugs).size, slugs.length);
  assert.deepEqual(Object.keys(arcade).sort(), slugs.slice().sort());
  for (const g of arcadeJson.games) {
    assert.ok(g.repo && typeof g.ref === "string" && typeof g.dir === "string", g.slug);
    assert.ok(new RegExp(g.roomRe), g.slug);
    for (const f of g.fixes || []) assert.ok(f.file && f.from && typeof f.to === "string" && Number.isInteger(f.count), g.slug);
  }
  assert.equal(arcadeGames({ games: [{ slug: "gate" }, { slug: "Bad Slug" }, { slug: "go" }] }).gate, undefined);
  assert.deepEqual(Object.keys(arcadeGames({ games: [{ slug: "gate" }, { slug: "Bad Slug" }] })), []);
});

test("games.json: every game on the single site has its folder, and the launcher opens it", () => {
  for (const g of arcadeJson.games) {
    const entry = games.games.find((x) => x.path === "/" + g.slug + "/");
    assert.ok(entry, "games.json has no entry with path /" + g.slug + "/");
  }
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<meta name="version" content="2\.2\.13">/);
  assert.match(html, /safePath\(g\.path\)/);
});

test("gameForPath: only known folders, and a bare folder name is spotted", () => {
  assert.equal(gameForPath(arcade, "/word-duel/js/app.js").game.slug, "word-duel");
  assert.equal(gameForPath(arcade, "/word-duel/js/app.js").sub, "/js/app.js");
  assert.equal(gameForPath(arcade, "/word-duel").bare, true);
  assert.equal(gameForPath(arcade, "/"), null);
  assert.equal(gameForPath(arcade, "/games.json"), null);
  assert.equal(gameForPath(arcade, "/not-a-game/x"), null);
});

// ---------- signed in ----------
test("signed in: a game's files pass with private, no-cache; its /api calls go straight to the function", async () => {
  const cookie = await signedIn();
  const page = await run("/word-duel/", { cookie });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "FILE");
  assert.equal(page.headers.get("cache-control"), "private, no-cache");
  const js = await run("/word-duel/js/app.js?v=7", { cookie, page: false });
  assert.equal(js.headers.get("cache-control"), "private, max-age=31536000, immutable");
  assert.equal(await run("/word-duel/api/check?w=CAT", { cookie, page: false }), undefined);
  assert.equal(await run("/", { cookie }), undefined); // the launcher page itself, as before
});

test("a bare folder name moves to the folder (so relative files load), on live and on previews", async () => {
  for (const ctx of [prod, preview]) {
    const r = await run("/liquid-sort?race=ABCDE", {}, {}, ctx);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "/liquid-sort/?race=ABCDE");
  }
});

test("signed in: room passes for online games (POST, same origin, right code shape, ROOM_KEY set)", async () => {
  const cookie = await signedIn();
  const ok = await run("/liquid-sort/gate/room-pass?room=abcde", { cookie, method: "POST", page: false, headers: { origin: ORIGIN } });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.ok(j.rp && j.exp === NOW + ROOM_PASS_SEC);
  assert.equal((await run("/liquid-sort/gate/room-pass?room=ABCDE", { cookie, page: false })).status, 405);
  assert.equal((await run("/liquid-sort/gate/room-pass?room=ABCDE", { cookie, method: "POST", page: false, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await run("/liquid-sort/gate/room-pass?room=AB1", { cookie, method: "POST", page: false })).status, 400);
  assert.equal((await run("/scroll-road/gate/room-pass?room=ABCDE", { cookie, method: "POST", page: false })).status, 400); // Scroll Road codes are 6 long
  assert.equal((await run("/mini-mischief/gate/room-pass?room=ABCDE", { cookie, method: "POST", page: false })).status, 404); // no online rooms
  assert.equal((await run("/liquid-sort/gate/room-pass?room=ABCDE", { cookie, method: "POST", page: false }, { env: { ROOM_KEY: "" } })).status, 503);
});

// v2.1.2: Verse Race v0.5.0 asks its folder's gate/room-pass when a room is made, with 5-letter codes from
// ABCDEFGHJKMNPQRSTUVWXYZ23456789 (no I, L, O, 0 or 1); its invite links are ?room=CODE, plus &b=N for the relay.
test("Verse Race: room passes for its codes, and its invite link opens that room for a guest", async () => {
  const cookie = await signedIn();
  const ok = await run("/verse-race/gate/room-pass?room=k7pq2", { cookie, method: "POST", page: false, headers: { origin: ORIGIN } });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).rp);
  for (const bad of ["ABCDI", "ABCD0", "ABCDL", "ABCD"]) assert.equal((await run("/verse-race/gate/room-pass?room=" + bad, { cookie, method: "POST", page: false })).status, 400, bad);
  const rp = await makeRoomPass(RK, "verse-race", "K7PQ2", NOW);
  const r = await run("/verse-race/?room=K7PQ2&b=1&rp=" + rp);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/verse-race/?room=K7PQ2&b=1");
  const guest = await roomCookie("verse-race", "K7PQ2");
  assert.equal(await (await run("/verse-race/?room=K7PQ2&b=1", { cookie: guest })).text(), "FILE");
  assert.equal(await (await run("/verse-race/verses.json?v=0.5.0", { cookie: guest, page: false })).text(), "FILE");
  assert.equal((await run("/verse-race/debug.html", { cookie: guest })).status, 403);
});

// ---------- invite links and room guests ----------
test("invite link: a room pass becomes a room cookie for that game and room, and leaves the address", async () => {
  const rp = await makeRoomPass(RK, "liquid-sort", "ABCDE", NOW);
  const r = await run("/liquid-sort/?race=ABCDE&k=tok123456&rp=" + rp);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/liquid-sort/?race=ABCDE&k=tok123456");
  const set = r.headers.get("set-cookie");
  assert.match(set, /^__Host-room=/);
  assert.match(set, /Path=\/; Max-Age=21600; HttpOnly; Secure; SameSite=Lax/);
  const value = set.split(";")[0].split("=")[1];
  assert.deepEqual(await readRoomCookie(RK, value, arcade, NOW), { g: "liquid-sort", r: "ABCDE", exp: NOW + ROOM_PASS_SEC });
});

test("invite link: refused for another game's pass, another room, an old pass, or a game without rooms", async () => {
  const rp = await makeRoomPass(RK, "liquid-sort", "ABCDE", NOW);
  assert.equal((await run("/word-duel/?rp=" + rp)).status, 403);                      // pass is for Liquid Sort
  assert.equal((await run("/liquid-sort/?race=ZZZZZ&rp=" + rp)).status, 403);         // link names another room
  const old = await makeRoomPass(RK, "liquid-sort", "ABCDE", NOW - ROOM_PASS_SEC - 5);
  assert.equal((await run("/liquid-sort/?rp=" + old)).status, 403);
  const forged = await makeRoomPass("some-other-key-0123456789abcdef", "liquid-sort", "ABCDE", NOW);
  assert.equal((await run("/liquid-sort/?rp=" + forged)).status, 403);
  const mm = await run("/mini-mischief/?rp=" + rp);                                  // no rooms: just the sign-in page
  assert.equal(mm.status, 200);
  assert.match(await mm.text(), /type="password"/);
});

test("room guest: that game's room page, its files and its /api; nothing else", async () => {
  const cookie = await roomCookie("word-duel", "ABCDE");
  assert.equal(await (await run("/word-duel/?room=ABCDE", { cookie })).text(), "FILE");
  assert.equal(await (await run("/word-duel/", { cookie })).text(), "FILE");
  assert.equal(await (await run("/word-duel/js/app.js", { cookie, page: false })).text(), "FILE");
  assert.equal(await (await run("/word-duel/api/check?w=CAT", { cookie, page: false })).text(), "FILE"); // straight to the function
  assert.equal((await run("/word-duel/?room=ZZZZZ", { cookie })).status, 403);            // another room
  assert.equal((await run("/word-duel/debug.html", { cookie })).status, 403);              // another page
  assert.equal((await run("/word-duel/other.html", { cookie, page: false })).status, 403);
  assert.equal((await run("/word-duel/gate/room-pass?room=ABCDE", { cookie, method: "POST", page: false })).status, 401); // can't invite others
  const other = await run("/scroll-road/", { cookie });                                   // another game: sign in
  assert.match(await other.text(), /type="password"/);
  assert.equal((await run("/scroll-road/js/net.js", { cookie, page: false })).status, 401);
  assert.match(await (await run("/", { cookie })).text(), /type="password"/);              // and the launcher
});

test("nobody: game pages ask for the password and come back after it; files and calls get a 401", async () => {
  const page = await run("/mini-mischief/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /action="\/mini-mischief\/"/);
  assert.equal((await run("/mini-mischief/index.html", { page: false })).status, 401);
  assert.equal((await run("/reversal/api/stats?names=a", { page: false })).status, 401);
  assert.equal((await run("/liquid-sort/gate/room-pass?room=ABCDE", { method: "POST", page: false })).status, 401);
  const login = await run("/mini-mischief/", { method: "POST", form: { password: PW } });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("location"), "/mini-mischief/");
  assert.match(login.headers.get("set-cookie"), /^__Host-launchpad=/);
});

test("sign out clears the room cookie too", async () => {
  const r = await run("/logout");
  const all = [];
  r.headers.forEach((v, k) => { if (k === "set-cookie") all.push(v); });
  const joined = all.join(" | ");
  assert.match(joined, /__Host-launchpad=;/);
  assert.match(joined, /__Host-room=;/);
});

test("previews without the test switch stay open, as before", async () => {
  assert.equal(await run("/word-duel/js/app.js", { page: false }, {}, preview), undefined);
  assert.equal(await run("/word-duel/", {}, {}, preview), undefined);
});

test("a key-version bump signs people out of the games as well", async () => {
  const over = deps();
  await over.store.set("key-version", "2");
  const r = await handleLauncher(req("/word-duel/", { cookie: await signedIn() }), prod, over);
  assert.match(await r.text(), /type="password"/);
});

// ---------- the games' functions ----------
test("function check: launcher cookie, or a room cookie for that game; open on previews", async () => {
  const env = (k) => ({ LAUNCHPAD_PASSWORD: PW, ROOM_KEY: RK })[k] || "";
  const call = async (game, cookie, ctx) => arcadeFunctionAllowed(new Request(ORIGIN + "/x/api/y", { headers: cookie ? { cookie } : {} }), ctx || prod, arcade[game], env, T0);
  assert.equal(await call("reversal", await signedIn()), true);
  assert.equal(await call("word-duel", await roomCookie("word-duel", "ABCDE")), true);
  assert.equal(await call("reversal", await roomCookie("word-duel", "ABCDE")), false);
  assert.equal(await call("reversal-gold", await roomCookie("reversal-gold", "ABCDE")), true); // rooms on so invite links can get a room pass
  assert.equal(await call("reversal-gold", await roomCookie("word-duel", "ABCDE")), false);
  assert.equal(await call("reversal", ""), false);
  assert.equal(await call("reversal", "", preview), true);
});

test("edge function: imports the game list and hands the static file to the gate", () => {
  const src = fs.readFileSync(new URL("../netlify/edge-functions/gate.js", import.meta.url), "utf8");
  assert.match(src, /import arcadeList from "\.\.\/\.\.\/arcade\.json"/);
  assert.match(src, /next: \(\) => context\.next\(\)/);
  assert.match(src, /path: "\/\*"/);
});

// ---------- the live switch ----------
// The same list with Parables marked not live, to test the switch now that every game is live.
const held = { arcade: arcadeGames({ games: arcadeJson.games.map((g) => (g.slug === "parables" ? Object.assign({}, g, { live: false }) : g)) }) };
test("live switch: 21 of 23 games live, Gearfall and Bible Snaps test only (Let There Be Rows since 2.0.3, Verse Race and Reversal Daily since 2.0.4, Bible 9s and Sprocket 3D since 2.0.7, Casting Lots since 2.0.8, Larder Ladder since 2.2.0, both Moto Racers since 2.2.2, Shovel Guy since 2.2.8; Gearfall added not live in 2.2.9, Bible Snaps added not live in 2.2.10)", () => {
  const live = arcadeJson.games.filter((g) => g.live === true).map((g) => g.slug).sort();
  assert.deepEqual(live, ["2-by-2", "bible-9s", "casting-lots", "daily-duel", "falling-tablets", "larder-ladder", "liquid-sort", "liquid-sort-bible", "mini-mischief", "moto-racer-eb", "moto-racer-fp", "parables", "reversal", "reversal-daily", "reversal-gold", "scroll-road", "shovel-guy", "sprocket", "sprocket3d", "verse-race", "word-duel"]);
  for (const g of arcadeJson.games) assert.equal(typeof g.live, "boolean", g.slug + " needs live: true or false");
  assert.equal(arcadeGames({ games: [{ slug: "x" }] }).x.live, false); // missing = not live
});

test("live switch: a game not marked live is closed on the live site, signed in or not, files and calls too", async () => {
  const cookie = await signedIn();
  // Every game is live now, so this checks the switch on a copy of the list with Parables set back to false.
  for (const slug of ["parables"]) {
    const page = await run("/" + slug + "/", { cookie }, held);
    assert.equal(page.status, 404, slug);
    assert.match(await page.text(), /isn&#39;t open yet/);
    assert.equal((await run("/" + slug + "/js/app.js", { cookie, page: false }, held)).status, 404, slug);
    assert.equal((await run("/" + slug + "/", {}, held)).status, 404, slug);
  }
  assert.equal((await run("/reversal-gold/", { cookie })).status, 200); // live (Judd, 2026-12-01)
  assert.equal((await run("/daily-duel/", { cookie })).status, 200);
  assert.equal((await run("/liquid-sort-bible/", { cookie })).status, 200); // live (Judd, 2026-12-03)
  assert.match(await (await run("/liquid-sort-bible/")).text(), /type="password"/, "signed out: the password page first");
  assert.equal((await run("/parables/", { cookie })).status, 200); // live (Judd, 2026-12-03)
  assert.equal((await run("/parables/prodigal-son/index.html", { cookie })).status, 200);
  assert.equal((await run("/parables/good-samaritan/", { cookie })).status, 200);
  assert.equal((await run("/verse-race/", { cookie })).status, 200);
  assert.equal((await run("/reversal-daily/", { cookie })).status, 200);
  assert.equal((await run("/bible-9s/", { cookie })).status, 200);
  assert.equal((await run("/sprocket3d/", { cookie })).status, 200);
  assert.equal((await run("/casting-lots/", { cookie })).status, 200);
  assert.match(await (await run("/bible-9s/")).text(), /type="password"/);
  assert.match(await (await run("/sprocket3d/")).text(), /type="password"/);
  assert.match(await (await run("/casting-lots/")).text(), /type="password"/);
  assert.match(await (await run("/parables/lost-coin/")).text(), /type="password"/); // signed out: the password page, like every live game
});

test("live switch: drafts still open those games, for testing (behind the test password when the switch is on)", async () => {
  assert.equal(await run("/parables/", {}, held, preview), undefined);  // preview without the test switch: open, as before
  const testOn = Object.assign({ env: { GATE_TEST_ON_PREVIEW: "1" } }, held);
  const r = await run("/parables/", { cookie: await signedIn() }, testOn, preview);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "FILE");
  assert.match(await (await run("/parables/", {}, testOn, preview)).text(), /type="password"/);
});

test("launcher page: games not live show 'not live yet' on the real site and open on drafts", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /var onDraft = location\.hostname\.indexOf\("--"\) !== -1;/);
  assert.match(html, /not live yet/);
});

test("Test tab (v2.1.6): opens each game's folder on the newest test build, no hand-kept test links", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /var TEST_SITE = "https:\/\/latest--game-launchpad-pickett\.netlify\.app";/);
  assert.match(html, /onTestSite \? testPath : TEST_SITE \+ testPath/);
  assert.doesNotMatch(html, /g\.testUrl|g\.testBuild|g\.testDate/);
  const list = JSON.parse(fs.readFileSync(new URL("../games.json", import.meta.url), "utf8")).games;
  for (const g of list) {
    for (const k of ["testUrl", "testBuild", "testDate"]) assert.equal(g[k], undefined, g.id + " still has " + k);
    assert.match(g.path, /^(\/[a-z0-9][a-z0-9-]*)+\/$/, g.id + " needs a folder path for the Test tab");
  }
});

test("Parables: one entry in the launcher and the build, with all eight levels", () => {
  const p = arcadeJson.games.filter((g) => g.repo === "sower-parables");
  assert.equal(p.length, 1);
  assert.equal(p[0].slug, "parables");
  for (const f of ["index.html", "lost-sheep", "lost-coin", "prodigal-son", "good-samaritan", "wise-foolish-builders", "talents", "ten-bridesmaids", "workers-vineyard", "unforgiving-servant"]) assert.ok(p[0].include.includes(f), f);
  const list = JSON.parse(fs.readFileSync(new URL("../games.json", import.meta.url), "utf8")).games;
  assert.deepEqual(list.filter((g) => g.site === "sower-pickett").map((g) => g.path), ["/parables/"]);
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<symbol id="i-parables"/);
  assert.match(html, /<symbol id="i-verse-race"/);
  assert.match(html, /<symbol id="i-reversal-daily"/);
  assert.match(html, /<symbol id="i-sprocket3d"/);
  assert.match(html, /<symbol id="i-bible-9s"/);
});

test("Sprocket 3D: live on the launcher, Test on the newest test build", () => {
  const entry = games.games.find((g) => g.id === "sprocket3d");
  assert.ok(entry);
  assert.equal(entry.name, "Sprocket 3D");
  assert.equal(entry.path, "/sprocket3d/");
  assert.equal(entry.liveUrl, null);
  assert.equal(entry.testUrl, undefined); // v2.1.6: the Test tab opens the folder on the newest test build
  const row = arcadeJson.games.find((g) => g.slug === "sprocket3d");
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.repo, "sprocket3d");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "game");
});

test("Bible 9s: live on the launcher, Test on the newest test build", () => {
  const entry = games.games.find((g) => g.id === "bible-9s");
  assert.ok(entry);
  assert.equal(entry.name, "Bible 9s");
  assert.equal(entry.path, "/bible-9s/");
  assert.equal(entry.liveUrl, null);
  assert.equal(entry.testUrl, undefined); // v2.1.6: the Test tab opens the folder on the newest test build
  const row = arcadeJson.games.find((g) => g.slug === "bible-9s");
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.repo, "bible-9s");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "site");
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-bible-9s"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /rx="14"/);
  assert.match(sym, /#2F4A3A/);
  assert.match(sym, /#E0A21A/);
  assert.match(sym, /translate\(36\.5 39\)/);
});

test("Casting Lots: live on the launcher in /casting-lots/, built from main with only the game's files", () => {
  const entry = games.games.find((g) => g.id === "casting-lots");
  assert.ok(entry);
  assert.equal(entry.name, "Casting Lots");
  assert.equal(entry.path, "/casting-lots/");
  assert.equal(entry.liveUrl, null);
  assert.equal(entry.testUrl, undefined); // v2.1.6: the Test tab opens the folder on the newest test build
  const row = arcadeJson.games.find((g) => g.slug === "casting-lots");
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.repo, "casting-lots");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "");
  assert.deepEqual(row.include, ["index.html", "css", "js", "data", "img"]);
  assert.equal(row.rooms, false);
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-casting-lots"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /rx="14"/);
  assert.match(sym, /#A0522D/); // the clay pot
});

test("Larder Ladder: live on the launcher in /larder-ladder/, built from main, with the drop icon (v2.2.0)", () => {
  const entry = games.games.find((g) => g.id === "larder-ladder");
  assert.ok(entry);
  assert.equal(entry.name, "Larder Ladder");
  assert.equal(entry.path, "/larder-ladder/");
  assert.equal(entry.liveUrl, null);
  assert.equal(entry.testUrl, undefined);
  const row = arcadeJson.games.find((g) => g.slug === "larder-ladder");
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.repo, "larder-ladder");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "");
  assert.deepEqual(row.include, ["index.html", "debug.html", "css", "js", "img"]);
  assert.equal(row.rooms, false);
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-larder-ladder"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /fill="#1b1730"/); // option B, the drop: dark kitchen
  assert.match(sym, /fill="#d8323f"/); // the pizza layer dropping
});

for (const [id, name, sky] of [["moto-racer-eb", "Moto Racer", "mreb-sky"], ["moto-racer-fp", "Moto Racer: Helmet Cam", "mrfp-sky"]]) {
  test(`${name}: live on the launcher in /${id}/, built from main, and its icon has a tile (v2.2.2)`, () => {
    const entry = games.games.find((g) => g.id === id);
    assert.ok(entry);
    assert.equal(entry.name, name);
    assert.equal(entry.path, `/${id}/`);
    assert.equal(entry.liveUrl, null);
    assert.equal(entry.testUrl, undefined);
    const row = arcadeJson.games.find((g) => g.slug === id);
    assert.ok(row);
    assert.equal(row.live, true);
    assert.equal(row.name, name);
    assert.equal(row.repo, id);
    assert.equal(row.ref, "main");
    assert.equal(row.dir, "");
    assert.deepEqual(row.include, ["index.html", "manifest.webmanifest", "css", "src", "assets"]);
    assert.equal(row.rooms, false);
    const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const sym = (html.match(new RegExp(`<symbol id="i-${id}"[^>]*>.*?</symbol>`, "s")) || [""])[0];
    assert.ok(sym.includes(`url(#${sky})`));
  });
}

test("Shovel Guy: live on the launcher in /shovel-guy/, built from main's committed site/ folder, and its icon has a tile (v2.2.8)", () => {
  const entry = games.games.find((g) => g.id === "shovel-guy");
  assert.ok(entry);
  assert.equal(entry.name, "Shovel Guy");
  assert.equal(entry.path, "/shovel-guy/");
  assert.equal(entry.liveUrl, null);
  assert.equal(entry.testUrl, undefined);
  const row = arcadeJson.games.find((g) => g.slug === "shovel-guy");
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.name, "Shovel Guy");
  assert.equal(row.repo, "shovel-guy");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "site"); // the Vite build, committed in the repo (the source is TypeScript)
  assert.equal(row.include, undefined); // the whole built folder
  assert.equal(row.rooms, false);
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<symbol id="i-shovel-guy"/);
});

test("Gearfall: test only (not live) in /gearfall/, built from main's files as they are, and its icon has a tile (v2.2.9)", () => {
  const entry = games.games.find((g) => g.id === "gearfall");
  assert.ok(entry);
  assert.equal(entry.name, "Gearfall");
  assert.equal(entry.path, "/gearfall/");
  assert.equal(entry.liveUrl, null);
  const row = arcadeJson.games.find((g) => g.slug === "gearfall");
  assert.ok(row);
  assert.equal(row.live, false); // test only until Gearfall v1.0.0
  assert.equal(row.name, "Gearfall");
  assert.equal(row.repo, "gearfall");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "");
  // v2.2.11: Gearfall v0.3.1 links icon.png and apple-touch-icon.png, and src/art.js loads art/.
  assert.deepEqual(row.include, ["index.html", "debug.html", "style.css", "icon.svg", "icon.png", "apple-touch-icon.png", "src", "art"]);
  assert.equal(row.rooms, false);
  assert.equal(arcade.gearfall.live, false);
});

test("Gearfall: launcher icon (Duo charge), rounded, with its own ids (v2.2.9)", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-gearfall"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /<clipPath id="gf-r"><rect width="64" height="64" rx="14"\/><\/clipPath>/);
  assert.match(sym, /fill="url\(#gf-sunset\)"/);
  assert.match(sym, /#1FB5AD/); // Juno's teal jacket
  assert.match(sym, /#FF7A1F/); // Ozzie's orange coveralls
  assert.doesNotMatch(sym, /url\(#(sunset|boom)\)/);
  for (const id of ["gf-r", "gf-sunset", "gf-boom"]) assert.equal((html.match(new RegExp('id="' + id + '"', "g")) || []).length, 1, id);
});

test("Bible Snaps: test only (not live) in /bible-snaps/, built from the site folder on main (v2.2.10)", () => {
  const entry = games.games.find((g) => g.id === "bible-snaps");
  assert.ok(entry);
  assert.equal(entry.name, "Bible Snaps");
  assert.equal(entry.path, "/bible-snaps/");
  assert.equal(entry.liveUrl, null);
  const row = arcadeJson.games.find((g) => g.slug === "bible-snaps");
  assert.ok(row);
  assert.equal(row.live, false); // test only
  assert.equal(row.name, "Bible Snaps");
  assert.equal(row.repo, "bible-snaps");
  assert.equal(row.ref, "main");
  assert.equal(row.dir, "site"); // the game's own built folder
  assert.equal(row.include, undefined); // the whole folder
  assert.equal(row.rooms, false);
  assert.equal(arcade["bible-snaps"].live, false);
});

test("Bible Snaps: launcher icon (Look closer), rounded, with its own ids (v2.2.10)", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-bible-snaps"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /<clipPath id="bsn-r"><rect width="64" height="64" rx="14"\/><\/clipPath>/);
  assert.match(sym, /#5A2F4A/); // plum ground
  assert.match(sym, /#F0C24B/); // gold lens rim
  assert.doesNotMatch(sym, /metadata|c2pa|<title>|<defs>/);
  for (const id of ["bsn-r", "bsn-c1", "bsn-c2"]) assert.equal((html.match(new RegExp('id="' + id + '"', "g")) || []).length, 1, id);
});

test("Shovel Guy: launcher icon from shovel-guy PR 1 (public/icons/icon.svg), rounded, with its own ids (v2.2.4)", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-shovel-guy"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /<clipPath id="sg-r"><rect width="64" height="64" rx="14"\/><\/clipPath>/);
  assert.match(sym, /fill="url\(#sg-sky\)"/);
  assert.match(sym, /fill="url\(#sg-lamp\)"/);
  assert.match(sym, /#ff8a1f/); // the orange hard hat
  assert.match(sym, /#9b4fd6/); // the purple Grump
  assert.doesNotMatch(sym, /metadata|c2pa|<title>/);
  for (const id of ["sg-r", "sg-sky", "sg-lamp"]) assert.equal((html.match(new RegExp('id="' + id + '"', "g")) || []).length, 1, id);
});

test("Moto Racer EB: launcher icon (Ramp Launch), rounded, with its own gradient id (v2.2.0)", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-moto-racer-eb"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /<clipPath id="mreb-r"><rect width="64" height="64" rx="14"\/><\/clipPath>/);
  assert.match(sym, /fill="url\(#mreb-sky\)"/);
  assert.match(sym, /#FF5A1F/); // the orange rider
  assert.doesNotMatch(sym, /metadata|c2pa/);
  assert.equal((html.match(/id="mreb-sky"/g) || []).length, 1);
  assert.equal((html.match(/id="sky"/g) || []).length, 0);
});

test("Moto Racer FP: launcher icon option A (Follow the leader), rounded, with its own ids (v2.2.1)", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (html.match(/<symbol id="i-moto-racer-fp"[^>]*>.*?<\/symbol>/s) || [""])[0];
  assert.match(sym, /viewBox="0 0 64 64"/);
  assert.match(sym, /<clipPath id="mrfp-r"><rect width="64" height="64" rx="14"\/><\/clipPath>/);
  assert.match(sym, /fill="url\(#mrfp-sky\)"/);
  assert.match(sym, /#2F7DEB/); // the blue rider ahead
  assert.match(sym, /#2DB36B/); // the green rider further on
  assert.match(sym, /#FF5A1F/); // your own orange gloves
  assert.equal((html.match(/id="mrfp-sky"/g) || []).length, 1);
  assert.equal((html.match(/id="mrfp-r"/g) || []).length, 1);
});

test("launcher icons: Reversal Gold chip, Scroll Road two sheep, Mini Mischief glasses on teal", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sym = (id) => (html.match(new RegExp('<symbol id="' + id + '"[^>]*>.*?</symbol>', "s")) || [""])[0];
  const rg = sym("i-reversal-gold");
  assert.equal((rg.match(/#e6c04a/g) || []).length, 1);
  assert.match(rg, /<circle cx="41" cy="25"[^>]*#e6c04a/);
  assert.doesNotMatch(rg, /<circle cx="41" cy="25"[^>]*#f5f5f5/);
  assert.doesNotMatch(rg, /cx="32" cy="34"/);
  const mm = sym("i-mischief");
  assert.match(mm, /fill="#47aba0"/);
  assert.doesNotMatch(mm, /#e9c7b8/);
  assert.doesNotMatch(mm, /#8a3a2b/);
  assert.doesNotMatch(mm, /<circle cx="32" cy="36"/);
  assert.doesNotMatch(mm, /<circle cx="20" cy="22"/);
  assert.match(mm, /<circle cx="18.55" cy="29.42"/);
  assert.match(mm, /<circle cx="45.60" cy="29.42"/);
  const sc = sym("i-scroll");
  assert.match(sc, /<ellipse[^>]*#3a2a2a/);
  assert.match(sc, /fill="#7a4e2e"/);
  assert.match(sc, /translate\(18\.8 -12\)/);
  assert.doesNotMatch(sym("i-parables"), /#d4b84a/);
});
