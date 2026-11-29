// Master tests for the shared game gate (netlify/lib/gate-game.js). Each game repo runs a copy
// against its own gate-config.js (see game-gate/README.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import cfg from "../game-gate/gate-config.example.js";
import {
  handleGame, functionAllowed, makeGameCookie, readGameCookie, makeRoomPass, GAME_COOKIE, ROOM_COOKIE
} from "../netlify/lib/gate-game.js";
import { signPass, parseCookies, nowSec, GATE_VERSION } from "../netlify/lib/gate-core.js";
import { makeKeyPair, randomKey } from "./helpers.js";

const EDGE_FILE = "../game-gate/edge-function.js";
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
const S0 = nowSec(T0);
const prod = { deploy: { context: "production" } };
const preview = { deploy: { context: "deploy-preview" } };
const ORIGIN = "https://" + cfg.site + ".netlify.app";
const ROOM = cfg.rooms ? "ABCDEFGH".slice(0, roomLen()) : "";
const keys = await makeKeyPair();
const other = await makeKeyPair();
const CK = randomKey(), RK = randomKey();

function roomLen() { for (let n = 4; n <= 8; n++) if (cfg.roomRe.test("ABCDEFGH".slice(0, n))) return n; return 5; }

function setup(over) {
  over = over || {};
  const env = Object.assign({ GATE_PUBLIC_KEY: keys.pub, GATE_COOKIE_KEY: CK, ROOM_KEY: RK }, over.env || {});
  const calls = { fetch: [], next: 0 };
  const version = over.version === undefined ? 1 : over.version;
  return {
    calls,
    deps: {
      env: (k) => env[k] || "",
      now: () => (over.now === undefined ? T0 : over.now),
      fetch: async (u) => {
        calls.fetch.push(String(u));
        if (version === "down") throw new Error("unreachable");
        return new Response(JSON.stringify({ v: version }), { headers: { "content-type": "application/json" } });
      },
      next: async () => { calls.next++; return new Response("FILE", { headers: over.fileHeaders || { "cache-control": "public, max-age=0" } }); }
    }
  };
}

function req(path, opts) {
  opts = opts || {};
  const h = new Headers();
  h.set("sec-fetch-dest", opts.page === false ? "script" : "document");
  if (opts.cookie) h.set("cookie", opts.cookie);
  if (opts.origin) h.set("origin", opts.origin);
  return new Request(ORIGIN + path, { method: opts.method || "GET", headers: h });
}

async function lp(over) {
  return signPass(over && over.key ? over.key : keys.priv, Object.assign({ g: cfg.site, kv: 1, iat: S0, exp: S0 + 60, jti: "abc" }, over && over.body));
}
async function gameCookie(body) {
  return GAME_COOKIE + "=" + (await makeGameCookie(CK, Object.assign({ kv: 1, iat: S0, chk: S0 }, body)));
}
function cookieFrom(res, name) {
  for (const sc of res.headers.getSetCookie()) { const c = parseCookies(sc.split(";")[0]); if (name in c) return { raw: sc, value: c[name] }; }
  return null;
}

test("gate version line matches the master copy", () => {
  for (const f of ["../netlify/lib/gate-game.js", "../netlify/lib/gate-core.js", EDGE_FILE]) {
    assert.ok(fs.readFileSync(new URL(f, import.meta.url), "utf8").startsWith("// gate v" + GATE_VERSION + "\n"), f);
  }
});

test("edge function config: whole site except the public files; never edge-cached", () => {
  const src = fs.readFileSync(new URL(EDGE_FILE, import.meta.url), "utf8");
  assert.ok(src.includes('path: "/*"'));
  for (const p of cfg.publicPaths) assert.ok(src.includes('"' + p + '"'), p);
  assert.ok(!/cache:\s*"manual"/.test(src));
});

test("previews stay open unless the test setting is on", async () => {
  const { deps } = setup({ env: { GATE_PUBLIC_KEY: "" } });
  assert.equal(await handleGame(req("/"), preview, cfg, deps), undefined);
  const on = setup({ env: { GATE_TEST_ON_PREVIEW: "1" } });
  const r = await handleGame(req("/"), preview, cfg, on.deps);
  assert.match(await r.text(), /Opening the launcher/);
});

test("a missing setting keeps the site locked", async () => {
  for (const missing of ["GATE_PUBLIC_KEY", "GATE_COOKIE_KEY"].concat(cfg.rooms ? ["ROOM_KEY"] : [])) {
    const { deps } = setup({ env: { [missing]: "" } });
    assert.equal((await handleGame(req("/"), prod, cfg, deps)).status, 503, missing);
  }
});

test("share image, favicon and manifest stay public", async () => {
  const { deps } = setup({ env: { GATE_PUBLIC_KEY: "" } });
  for (const p of cfg.publicPaths) assert.equal(await handleGame(req(p, { page: false }), prod, cfg, deps), undefined, p);
});

test("no cookie: page opens get share tags and a move on to the launcher", async () => {
  const { deps } = setup();
  const r = await handleGame(req("/?x=1"), prod, cfg, deps);
  const body = await r.text();
  assert.equal(r.status, 200);
  assert.ok(body.includes(cfg.shareTags));
  assert.ok(body.includes('http-equiv="refresh" content="0;url=https://game-launchpad-pickett.netlify.app/go?game=' + cfg.site + '&amp;path=%2F%3Fx%3D1"'));
  assert.ok(!body.includes("&amp;to="), "the live site never names another destination");
});

test("a cached game file loaded with no cookie is turned away", async () => {
  const { deps, calls } = setup();
  const r = await handleGame(req("/js/app.js?v=1.0", { page: false }), prod, cfg, deps);
  assert.equal(r.status, 401);
  assert.equal(calls.next, 0);
});

test("a good pass becomes a 30-day cookie and is stripped from the address", async () => {
  const { deps } = setup();
  const r = await handleGame(req("/?a=1&lp=" + (await lp())), prod, cfg, deps);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/?a=1");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  const c = cookieFrom(r, GAME_COOKIE);
  assert.match(c.raw, /Max-Age=2592000; HttpOnly; Secure; SameSite=Lax/);
  assert.deepEqual(await readGameCookie(CK, c.value, S0), { kv: 1, iat: S0, chk: S0 });
});

test("a bad, expired or wrong-game pass is turned away", async () => {
  const { deps } = setup();
  const bad = [
    "junk.junk",
    await lp({ key: other.priv }),
    await lp({ body: { g: "another-game" } }),
    await lp({ body: { iat: S0 - 120, exp: S0 - 1 } }),
    await lp({ body: { exp: S0 + 3600 } })
  ];
  for (const t of bad) {
    const r = await handleGame(req("/?lp=" + encodeURIComponent(t)), prod, cfg, deps);
    assert.equal(r.status, 403);
    assert.equal(cookieFrom(r, GAME_COOKIE), null);
  }
});

test("a pass with an old key version is turned away", async () => {
  const { deps } = setup({ version: 2 });
  const r = await handleGame(req("/?lp=" + (await lp())), prod, cfg, deps);
  assert.equal(r.status, 403);
});

test("script, image and sound requests don't call the version endpoint", async () => {
  const { deps, calls } = setup();
  const c = await gameCookie({ chk: S0 - 3600 });
  for (const p of ["/js/app.js?v=1.0", "/img/a.png", "/sounds/a.mp3"]) {
    const r = await handleGame(req(p, { page: false, cookie: c }), prod, cfg, deps);
    assert.equal(await r.text(), "FILE");
  }
  assert.equal(calls.fetch.length, 0);
});

test("cache headers: never public, versioned files cached a year in the browser", async () => {
  const { deps } = setup({ fileHeaders: { "cache-control": "public, max-age=86400" } });
  const c = await gameCookie();
  const v = await handleGame(req("/js/app.js?v=1.0", { page: false, cookie: c }), prod, cfg, deps);
  assert.equal(v.headers.get("cache-control"), "private, max-age=31536000, immutable");
  const w = await handleGame(req("/data.txt", { page: false, cookie: c }), prod, cfg, deps);
  assert.equal(w.headers.get("cache-control"), "private, no-cache", "a site header like public, max-age=86400 never survives the gate");
  const p = await handleGame(req("/", { cookie: c }), prod, cfg, deps);
  assert.equal(p.headers.get("cache-control"), "private, no-cache");
  assert.equal(p.headers.get("referrer-policy"), "no-referrer");
});

test("an old key version is turned away on page open", async () => {
  const { deps } = setup({ version: 2 });
  const r = await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 600 }) }), prod, cfg, deps);
  assert.match(await r.text(), /Opening the launcher/);
  assert.match(cookieFrom(r, GAME_COOKIE).raw, /Max-Age=0/);
});

test("page opens re-check the version only after 5 minutes, then refresh the cookie", async () => {
  const a = setup();
  await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 60 }) }), prod, cfg, a.deps);
  assert.equal(a.calls.fetch.length, 0);
  const b = setup();
  const r = await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 600 }) }), prod, cfg, b.deps);
  assert.deepEqual(b.calls.fetch, ["https://game-launchpad-pickett.netlify.app/gate/version"]);
  assert.equal((await readGameCookie(CK, cookieFrom(r, GAME_COOKIE).value, S0)).chk, S0);
});

test("version endpoint unreachable: grace period, then locked", async () => {
  const within = setup({ version: "down" });
  const ok = await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 10 * 60 }) }), prod, cfg, within.deps);
  assert.equal(await ok.text(), "FILE");
  const after = setup({ version: "down" });
  const locked = await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 16 * 60 }) }), prod, cfg, after.deps);
  assert.match(await locked.text(), /Opening the launcher/);
  assert.equal(after.calls.next, 0);
});

test("a cookie older than 30 days or signed with another key is refused", async () => {
  const { deps } = setup();
  const old = await gameCookie({ iat: S0 - 31 * 86400, chk: S0 });
  assert.match(await (await handleGame(req("/", { cookie: old }), prod, cfg, deps)).text(), /Opening the launcher/);
  const forged = GAME_COOKIE + "=" + (await makeGameCookie(randomKey(), { kv: 1, iat: S0, chk: S0 }));
  assert.equal((await handleGame(req("/x.js", { page: false, cookie: forged }), prod, cfg, deps)).status, 401);
});

test("/logout clears the game and room cookies", async () => {
  const { deps } = setup();
  const r = await handleGame(req("/logout"), prod, cfg, deps);
  const sc = r.headers.getSetCookie();
  assert.equal(sc.length, 2);
  assert.ok(sc.every((c) => /Max-Age=0/.test(c)));
});

test("on a test preview, the gate uses the launcher draft and the stand-in key version", async () => {
  const { deps, calls } = setup({ env: { GATE_TEST_ON_PREVIEW: "1", GATE_LAUNCHER_URL: "https://launchpad--game-launchpad-pickett.netlify.app", GATE_TEST_KEY_VERSION: "1" } });
  const r = await handleGame(new Request("https://abc--" + cfg.site + ".netlify.app/", { headers: { "sec-fetch-dest": "document" } }), preview, cfg, deps);
  const body = await r.text();
  assert.ok(body.includes("https://launchpad--game-launchpad-pickett.netlify.app/go?game=" + cfg.site + "&amp;path=%2F&amp;to=https%3A%2F%2Fabc--" + cfg.site + ".netlify.app"));
  const live = setup({ env: { GATE_LAUNCHER_URL: "https://evil.example", GATE_TEST_KEY_VERSION: "9" } });
  const r2 = await handleGame(req("/", { cookie: await gameCookie({ chk: S0 - 600 }) }), prod, cfg, live.deps);
  assert.equal(await r2.text(), "FILE");
  assert.deepEqual(live.calls.fetch, ["https://game-launchpad-pickett.netlify.app/gate/version"], "live ignores preview-only settings");
  assert.equal(calls.fetch.length, 0);
});

// ---------- room passes (online games) ----------
const roomTest = cfg.rooms ? test : test.skip;

roomTest("a signed-in host can mint a room pass; nobody else can", async () => {
  const { deps } = setup();
  const r = await handleGame(req("/gate/room-pass?room=" + ROOM.toLowerCase(), { method: "POST", page: false, cookie: await gameCookie(), origin: ORIGIN }), prod, cfg, deps);
  const j = await r.json();
  assert.equal(j.exp, S0 + 6 * 3600);
  assert.ok(j.rp);
  assert.equal((await handleGame(req("/gate/room-pass?room=" + ROOM, { method: "POST", page: false }), prod, cfg, deps)).status, 401);
  assert.equal((await handleGame(req("/gate/room-pass?room=" + ROOM, { method: "POST", page: false, cookie: await gameCookie(), origin: "https://evil.example" }), prod, cfg, deps)).status, 403);
  assert.equal((await handleGame(req("/gate/room-pass?room=../x", { method: "POST", page: false, cookie: await gameCookie() }), prod, cfg, deps)).status, 400);
});

async function guest(room) {
  const { deps } = setup();
  const rp = await makeRoomPass(RK, cfg.site, room || ROOM, S0);
  return handleGame(req("/?room=" + ROOM + "&k=secret&rp=" + rp), prod, cfg, deps);
}

roomTest("an invite link's room pass becomes a room cookie for that room only", async () => {
  const r = await guest();
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/?room=" + ROOM + "&k=secret");
  const c = cookieFrom(r, ROOM_COOKIE);
  assert.match(c.raw, /Max-Age=21600;/);
  assert.equal((await guest("ZZZZZZZZ".slice(0, ROOM.length))).status, 403, "pass for another room");
});

roomTest("a room cookie opens only its own room page, its files and its calls", async () => {
  const c = ROOM_COOKIE + "=" + cookieFrom(await guest(), ROOM_COOKIE).value;
  const { deps } = setup();
  assert.equal(await (await handleGame(req("/?room=" + ROOM + "&k=s", { cookie: c }), prod, cfg, deps)).text(), "FILE");
  assert.equal(await (await handleGame(req("/", { cookie: c }), prod, cfg, deps)).text(), "FILE", "a refresh after the game tidies the address");
  assert.equal(await (await handleGame(req("/js/net.js?v=1", { page: false, cookie: c }), prod, cfg, deps)).text(), "FILE");
  assert.equal((await handleGame(req("/?room=QQQQQQQQ".slice(0, 7 + ROOM.length), { cookie: c }), prod, cfg, deps)).status, 403);
  assert.match(await (await handleGame(req("/debug.html", { cookie: c }), prod, cfg, deps)).text(), /Ask the host/);
  assert.equal((await handleGame(req("/debug.html", { page: false, cookie: c }), prod, cfg, deps)).status, 403);
  assert.equal((await handleGame(req("/gate/room-pass?room=" + ROOM, { method: "POST", page: false, cookie: c }), prod, cfg, deps)).status, 403);
  assert.equal(await functionAllowed(new Request(ORIGIN + "/api/check?w=CAT", { headers: { cookie: c } }), prod, cfg, deps.env, T0), true);
  assert.equal(await functionAllowed(new Request(ORIGIN + "/api/check"), prod, cfg, deps.env, T0), false);
  assert.equal(await functionAllowed(new Request(ORIGIN + "/api/check"), preview, cfg, deps.env, T0), true);
});

roomTest("room passes and cookies end at the 6-hour cap", async () => {
  const c = ROOM_COOKIE + "=" + cookieFrom(await guest(), ROOM_COOKIE).value;
  const late = setup({ now: T0 + 6 * 3600 * 1000 + 1000 });
  assert.match(await (await handleGame(req("/?room=" + ROOM, { cookie: c }), prod, cfg, late.deps)).text(), /Ask the host/);
  const rp = await makeRoomPass(RK, cfg.site, ROOM, S0 - 6 * 3600 - 1);
  const { deps } = setup();
  assert.equal((await handleGame(req("/?room=" + ROOM + "&rp=" + rp), prod, cfg, deps)).status, 403);
});

roomTest("an old invite link with no room pass asks for a new link instead of the password", async () => {
  const { deps } = setup();
  assert.match(await (await handleGame(req("/?room=" + ROOM + "&k=s"), prod, cfg, deps)).text(), /Ask the host for a new link/);
});
