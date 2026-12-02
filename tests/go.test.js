// Launcher v1.4: /go and launcher passes. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { COOKIE_NAME, makeLauncherCookie } from "../netlify/lib/auth.js";
import { handleLauncher, allowedSites, destinationOrigin } from "../netlify/lib/launcher.js";
import { verifyPass, signPass, passProblem, nowSec, cryptoSupport } from "../netlify/lib/gate-core.js";
import { makeKeyPair } from "./helpers.js";

const PW = "correct horse battery staple";
const games = JSON.parse(fs.readFileSync(new URL("../games.json", import.meta.url), "utf8"));
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
const prod = { deploy: { context: "production" } };
const preview = { deploy: { context: "deploy-preview" } };

function store(kv) {
  const m = new Map(kv ? [["key-version", String(kv)]] : []);
  return { async get(k) { return m.has(k) ? m.get(k) : null; }, async set(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function deps(env, over) {
  return Object.assign({ env: (k) => env[k] || "", store: store(), games, now: () => T0, sleep: async () => {}, ip: "x" }, over || {});
}
async function cookie(kv) { return COOKIE_NAME + "=" + (await makeLauncherCookie(PW, kv, nowSec(T0))); }
function req(path, c) {
  const h = new Headers({ "sec-fetch-dest": "document" });
  if (c) h.set("cookie", c);
  return new Request("https://game-launchpad-pickett.netlify.app" + path, { headers: h });
}

test("allowlist comes from games.json live addresses only", () => {
  const s = allowedSites(games);
  assert.ok(s["word-duel-47c7fc"]);
  assert.ok(s["scroll-road-pickett"]);
  const liveSites = new Set();
  for (const g of games.games) {
    try { if (new URL(g.liveUrl).host === g.site + ".netlify.app") liveSites.add(g.site); } catch (e) {}
  }
  assert.equal(Object.keys(s).length, liveSites.size);
  assert.deepEqual(allowedSites({ games: [{ site: "evil", liveUrl: "https://evil.example/" }, { site: "a", liveUrl: "https://b.netlify.app/" }] }), {});
});

test("destination: live only goes to the game's own live address", () => {
  assert.equal(destinationOrigin("word-duel-47c7fc", "https://abc--word-duel-47c7fc.netlify.app", true), "https://word-duel-47c7fc.netlify.app");
  assert.equal(destinationOrigin("word-duel-47c7fc", "https://abc--word-duel-47c7fc.netlify.app", false), "https://abc--word-duel-47c7fc.netlify.app");
  assert.equal(destinationOrigin("word-duel-47c7fc", "https://abc--other.netlify.app", false), "https://word-duel-47c7fc.netlify.app");
  assert.equal(destinationOrigin("word-duel-47c7fc", "https://evil.example", false), "https://word-duel-47c7fc.netlify.app");
});

for (const alg of ["ed25519", "p256"]) {
  test("/go signs a pass for that one game (" + alg + ")", async () => {
    const k = await makeKeyPair(alg);
    const r = await handleLauncher(req("/go?game=word-duel-47c7fc&path=%2F%3Froom%3DABCDE", await cookie(1)), prod,
      deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv }));
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("cache-control"), "no-store");
    const loc = new URL(r.headers.get("location"));
    assert.equal(loc.origin, "https://word-duel-47c7fc.netlify.app");
    assert.equal(loc.pathname, "/");
    assert.equal(loc.searchParams.get("room"), "ABCDE");
    const pass = await verifyPass(k.pub, loc.searchParams.get("lp"));
    assert.equal(pass.g, "word-duel-47c7fc");
    assert.equal(pass.kv, 1);
    assert.equal(pass.exp - pass.iat, 60);
    assert.equal(passProblem(pass, "word-duel-47c7fc", nowSec(T0)), null);
    assert.equal(passProblem(pass, "scroll-road-pickett", nowSec(T0)), "wrong-game");
    assert.equal(passProblem(pass, "word-duel-47c7fc", nowSec(T0) + 61), "expired");
    // the public key can check but not make a pass
    await assert.rejects(signPass(k.pub, { g: "x" }));
  });
}

test("/go refuses games that aren't on the launcher", async () => {
  const k = await makeKeyPair();
  const r = await handleLauncher(req("/go?game=evil", await cookie(1)), prod, deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv }));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("location"), null);
});

test("/go ignores outside paths and sends to the game's home instead", async () => {
  const k = await makeKeyPair();
  const r = await handleLauncher(req("/go?game=word-duel-47c7fc&path=%2F%2Fevil.example", await cookie(1)), prod, deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv }));
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.host, "word-duel-47c7fc.netlify.app");
  assert.equal(loc.pathname, "/");
});

test("/go without a launcher cookie asks for the password first, then comes back", async () => {
  const r = await handleLauncher(req("/go?game=word-duel-47c7fc"), prod, deps({ LAUNCHPAD_PASSWORD: PW }));
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /type="password"/);
  assert.match(body, /action="\/go\?game=word-duel-47c7fc"/);
});

test("/go uses the current key version", async () => {
  const k = await makeKeyPair();
  const r = await handleLauncher(req("/go?game=scroll-road-pickett", await cookie(3)), prod, deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv }, { store: store(3) }));
  const pass = await verifyPass(k.pub, new URL(r.headers.get("location")).searchParams.get("lp"));
  assert.equal(pass.kv, 3);
});

test("/go with an old launcher cookie asks for the password again", async () => {
  const k = await makeKeyPair();
  const r = await handleLauncher(req("/go?game=scroll-road-pickett", await cookie(1)), prod, deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv }, { store: store(2) }));
  assert.match(await r.text(), /type="password"/);
});

test("/go with no signing key says games aren't set up", async () => {
  const r = await handleLauncher(req("/go?game=scroll-road-pickett", await cookie(1)), prod, deps({ LAUNCHPAD_PASSWORD: PW }));
  assert.equal(r.status, 503);
});

test("/go on a preview without the test switch just opens the game, no pass", async () => {
  const r = await handleLauncher(req("/go?game=scroll-road-pickett"), preview, deps({}));
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.origin, "https://scroll-road-pickett.netlify.app");
  assert.equal(loc.searchParams.get("lp"), null);
});

test("/go on a test preview may send to the game's own preview address", async () => {
  const k = await makeKeyPair();
  const r = await handleLauncher(req("/go?game=scroll-road-pickett&to=" + encodeURIComponent("https://test--scroll-road-pickett.netlify.app"), await cookie(1)), preview,
    deps({ LAUNCHPAD_PASSWORD: PW, GATE_SIGNING_KEY: k.priv, GATE_TEST_ON_PREVIEW: "1" }));
  assert.equal(new URL(r.headers.get("location")).origin, "https://test--scroll-road-pickett.netlify.app");
});

test("crypto check reports Ed25519 and P-256 support", async () => {
  const r = await handleLauncher(new Request("https://x.netlify.app/gate/crypto-check"), prod, deps({}));
  const j = await r.json();
  assert.equal(typeof j.ed25519, "boolean");
  assert.equal(j.p256, true);
  assert.deepEqual(j, await cryptoSupport());
});

test("Play buttons on the Live tab go through /go", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes('"/go?game=" + encodeURIComponent(g.site)'));
});
