// Launcher gate tests (v1.3). Run: npm test   (node --test "tests/*.test.js")
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  COOKIE_NAME, PUBLIC_PATHS, MAX_AGE_SEC, isPublicPath, passwordsMatch, makeLauncherCookie, readLauncherCookie
} from "../netlify/lib/auth.js";
import {
  handleLauncher, nextFailRecord, readKeyVersion, storeName,
  FREE_TRIES, FIRST_WAIT_SEC, MAX_WAIT_SEC
} from "../netlify/lib/launcher.js";
import { parseCookies, nowSec } from "../netlify/lib/gate-core.js";

const PW = "correct horse battery staple";
const games = JSON.parse(fs.readFileSync(new URL("../games.json", import.meta.url), "utf8"));
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

function fakeStore(initial, opts) {
  const m = new Map(Object.entries(initial || {}));
  const down = opts && opts.down;
  return {
    m,
    async get(k) { if (down) throw new Error("down"); return m.has(k) ? m.get(k) : null; },
    async set(k, v) { if (down) throw new Error("down"); m.set(k, v); },
    async delete(k) { if (down) throw new Error("down"); m.delete(k); }
  };
}

function deps(over) {
  const slept = [];
  const env = Object.assign({ LAUNCHPAD_PASSWORD: PW }, (over && over.env) || {});
  return Object.assign({
    env: (k) => env[k] || "",
    store: fakeStore(),
    games,
    now: () => T0,
    sleep: async (ms) => { slept.push(ms); },
    ip: "203.0.113.9",
    slept
  }, over || {}, { env: (k) => env[k] || "" });
}

const prod = { deploy: { context: "production" } };
const preview = { deploy: { context: "deploy-preview" } };

function req(path, opts) {
  opts = opts || {};
  const headers = new Headers(opts.headers || {});
  if (opts.page !== false && !headers.has("sec-fetch-dest")) headers.set("sec-fetch-dest", "document");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const init = { method: opts.method || "GET", headers };
  if (opts.form) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    init.body = new URLSearchParams(opts.form).toString();
  }
  return new Request("https://game-launchpad-pickett.netlify.app" + path, init);
}

async function signedInCookie(kv, iatMs) {
  return COOKIE_NAME + "=" + (await makeLauncherCookie(PW, kv, nowSec(iatMs === undefined ? T0 : iatMs)));
}

test("public paths: share image, favicon, version endpoint, crypto check", () => {
  assert.deepEqual(PUBLIC_PATHS, ["/img/og-image.png", "/favicon.svg", "/gate/version", "/gate/crypto-check"]);
  assert.equal(isPublicPath("/"), false);
  assert.equal(isPublicPath("/games.json"), false);
});

test("passwordsMatch only for the same non-empty password", async () => {
  assert.equal(await passwordsMatch(PW, PW), true);
  assert.equal(await passwordsMatch(PW + "x", PW), false);
  assert.equal(await passwordsMatch("", PW), false);
  assert.equal(await passwordsMatch(PW, ""), false);
});

test("launcher cookie carries the key version, not the password, and lasts 30 days", async () => {
  const c = await makeLauncherCookie(PW, 3, 1000);
  assert.equal(c.includes(PW), false);
  assert.deepEqual(await readLauncherCookie(c, PW, 1000), { kv: 3, iat: 1000 });
  assert.equal(await readLauncherCookie(c, "other password", 1000), null);
  assert.equal(await readLauncherCookie(c, PW, 1000 + MAX_AGE_SEC + 1), null);
  assert.equal(MAX_AGE_SEC, 60 * 60 * 24 * 30);
});

test("gate is off on previews without the test switch", async () => {
  assert.equal(await handleLauncher(req("/"), preview, deps({ env: { LAUNCHPAD_PASSWORD: "" } })), undefined);
});

test("test switch turns the gate on for a preview", async () => {
  const r = await handleLauncher(req("/"), preview, deps({ env: { GATE_TEST_ON_PREVIEW: "1" } }));
  assert.equal(r.status, 200);
  assert.match(await r.text(), /type="password"/);
});

test("preview and live use different stores", () => {
  assert.equal(storeName(prod), "gate");
  assert.equal(storeName(preview), "gate-preview");
});

test("missing password keeps the live site locked", async () => {
  const r = await handleLauncher(req("/"), prod, deps({ env: { LAUNCHPAD_PASSWORD: "" } }));
  assert.equal(r.status, 403);
});

test("login page keeps its share tags and is not cached", async () => {
  const r = await handleLauncher(req("/"), prod, deps());
  const body = await r.text();
  assert.match(body, /og:image/);
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("right password sets a cookie with the current key version and returns to the same page", async () => {
  const d = deps({ store: fakeStore({ "key-version": "4" }) });
  const r = await handleLauncher(req("/go?game=word-duel-47c7fc&path=%2F", { method: "POST", form: { password: PW } }), prod, d);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/go?game=word-duel-47c7fc&path=%2F");
  const sc = r.headers.get("set-cookie");
  assert.match(sc, new RegExp("^" + COOKIE_NAME + "="));
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=Lax/); assert.match(sc, /Path=\//);
  assert.match(sc, new RegExp("Max-Age=" + MAX_AGE_SEC));
  const val = parseCookies(sc.split(";")[0])[COOKIE_NAME];
  assert.equal((await readLauncherCookie(val, PW, nowSec(T0))).kv, 4);
});

test("bounce back goes only to a path on the same site", async () => {
  const r = await handleLauncher(new Request("https://game-launchpad-pickett.netlify.app//evil.example/x", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-dest": "document" },
    body: "password=" + encodeURIComponent(PW)
  }), prod, deps());
  assert.equal(r.headers.get("location"), "/");
});

test("wrong password: no cookie, a short wait, and the try is counted", async () => {
  const d = deps();
  const r = await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
  assert.equal(r.headers.get("set-cookie"), null);
  assert.match(await r.text(), /didn&#39;t work/);
  assert.deepEqual(d.slept, [1000]);
  const keys = [...d.store.m.keys()].filter((k) => k.startsWith("fails/"));
  assert.equal(keys.length, 1);
  assert.equal(keys[0].includes("203.0.113.9"), false, "the store never holds the raw IP");
});

test("after 5 wrong tries the next tries wait, doubling, capped at 15 minutes", () => {
  let rec = null;
  const now = 1000;
  for (let i = 1; i < FREE_TRIES; i++) { rec = nextFailRecord(rec, now); assert.equal(rec.until, 0); }
  rec = nextFailRecord(rec, now); assert.equal(rec.until, now + FIRST_WAIT_SEC);
  rec = nextFailRecord(rec, now); assert.equal(rec.until, now + FIRST_WAIT_SEC * 2);
  for (let i = 0; i < 20; i++) rec = nextFailRecord(rec, now);
  assert.equal(rec.until, now + MAX_WAIT_SEC);
  // forgotten after 15 quiet minutes
  assert.equal(nextFailRecord(rec, now + 16 * 60).n, 1);
});

test("5 free tries: each of the first 5 wrong tries says it didn't work; the 6th is the first refused", async () => {
  const d = deps();
  for (let i = 1; i <= FREE_TRIES; i++) {
    const r = await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
    assert.equal(r.status, 200, "try " + i);
    assert.match(await r.text(), /didn&#39;t work/, "try " + i);
  }
  const sixth = await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
  assert.equal(sixth.status, 429);
  assert.match(await sixth.text(), /Too many tries/);
});

test("during a wait the password is not checked, even when right", async () => {
  const d = deps();
  for (let i = 0; i < FREE_TRIES; i++) await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
  const r = await handleLauncher(req("/", { method: "POST", form: { password: PW } }), prod, d);
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("set-cookie"), null);
});

test("the wait ends on its own (slow down, never lock out)", async () => {
  const d = deps();
  for (let i = 0; i < FREE_TRIES; i++) await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
  const later = deps({ store: d.store, now: () => T0 + (FIRST_WAIT_SEC + 1) * 1000 });
  const r = await handleLauncher(req("/", { method: "POST", form: { password: PW } }), prod, later);
  assert.equal(r.status, 303);
});

test("store down: tries are slowed but the password is still checked", async () => {
  const d = deps({ store: fakeStore({}, { down: true }) });
  const bad = await handleLauncher(req("/", { method: "POST", form: { password: "nope" } }), prod, d);
  assert.equal(bad.headers.get("set-cookie"), null);
  assert.ok(d.slept.includes(2000));
  const good = await handleLauncher(req("/", { method: "POST", form: { password: PW } }), prod, d);
  assert.equal(good.headers.get("set-cookie"), null, "no cookie without a key version");
  assert.match(await good.text(), /isn&#39;t working right now/);
});

test("a valid cookie lets the page through", async () => {
  const r = await handleLauncher(req("/", { cookie: await signedInCookie(1) }), prod, deps());
  assert.equal(r, undefined);
});

test("an old key version is turned away on page open", async () => {
  const d = deps({ store: fakeStore({ "key-version": "2" }) });
  const r = await handleLauncher(req("/", { cookie: await signedInCookie(1) }), prod, d);
  assert.match(await r.text(), /type="password"/);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
});

test("file requests don't read the key version", async () => {
  let reads = 0;
  const store = fakeStore({ "key-version": "9" });
  const counting = { get: async (k) => { reads++; return store.get(k); }, set: store.set, delete: store.delete };
  const r = await handleLauncher(req("/games.json", { page: false, cookie: await signedInCookie(1) }), prod, deps({ store: counting }));
  assert.equal(r, undefined);
  assert.equal(reads, 0);
});

test("/logout clears the cookie", async () => {
  const r = await handleLauncher(req("/logout"), prod, deps());
  assert.match(r.headers.get("set-cookie"), new RegExp("^" + COOKIE_NAME + "=; .*Max-Age=0"));
  assert.match(await r.text(), /signed out/);
});

test("key version defaults to 1 and rejects junk", async () => {
  assert.equal(await readKeyVersion(fakeStore()), 1);
  assert.equal(await readKeyVersion(fakeStore({ "key-version": " 7\n" })), 7);
  await assert.rejects(readKeyVersion(fakeStore({ "key-version": "x" })));
  await assert.rejects(readKeyVersion(null));
});

test("edge function config matches netlify.toml and covers everything but public files", () => {
  const src = fs.readFileSync(new URL("../netlify/edge-functions/gate.js", import.meta.url), "utf8");
  const toml = fs.readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
  const list = '["/img/og-image.png", "/favicon.svg", "/gate/version"]';
  assert.ok(src.includes('path: "/*"'));
  assert.ok(src.includes("excludedPath: " + list));
  assert.ok(toml.includes("excludedPath = " + list));
  assert.ok(!/cache:\s*"manual"/.test(src), "the gate must never use edge caching");
  const v = fs.readFileSync(new URL("../netlify/edge-functions/gate-version.js", import.meta.url), "utf8");
  assert.ok(v.includes('cache: "manual"') && v.includes("s-maxage=300"));
});
