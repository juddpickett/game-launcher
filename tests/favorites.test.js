// v2.1: favorites on the Live tab (star up to 4 games, pinned to a row at the top) and the Live/Test switch at the bottom.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");

// The favorites rules live between markers in index.html's script; run that exact code here.
const src = (html.match(/\/\* favorites:start \*\/([\s\S]*?)\/\* favorites:end \*\//) || [])[1];
const { cleanFavs, toggleFav, FAV_MAX } = new Function(src + "; return { cleanFavs, toggleFav, FAV_MAX };")();
const keys = ["sprocket", "2by2", "wordduel", "daily-duel", "scroll", "reversal"];

test("favorites: the rules are in the page", () => {
  assert.ok(src, "favorites:start / favorites:end markers missing");
  assert.equal(FAV_MAX, 4);
});

test("favorites: star pins in tap order, star again unpins", () => {
  let r = toggleFav([], "wordduel");
  assert.deepEqual(r, { list: ["wordduel"], full: false });
  r = toggleFav(r.list, "scroll");
  assert.deepEqual(r.list, ["wordduel", "scroll"]);
  r = toggleFav(r.list, "wordduel");
  assert.deepEqual(r, { list: ["scroll"], full: false });
});

test("favorites: a 5th star changes nothing and reports full", () => {
  const four = ["sprocket", "2by2", "wordduel", "daily-duel"];
  const r = toggleFav(four, "scroll");
  assert.equal(r.full, true);
  assert.deepEqual(r.list, four);
  assert.deepEqual(toggleFav(four, "2by2"), { list: ["sprocket", "wordduel", "daily-duel"], full: false });
});

test("favorites: saved list is cleaned (unknown games, repeats, junk, more than 4)", () => {
  assert.deepEqual(cleanFavs(["gone", "scroll", "scroll", 7, null, "reversal"], keys), ["scroll", "reversal"]);
  assert.deepEqual(cleanFavs(keys, keys), keys.slice(0, 4));
  assert.deepEqual(cleanFavs("not a list", keys), []);
  assert.deepEqual(cleanFavs(null, keys), []);
});

test("favorites: stored on this device only, stars only on the Live tab", () => {
  assert.match(html, /var FAV_STORE = "launchpad-favorites";/);
  assert.match(html, /localStorage\.setItem\(FAV_STORE/);
  assert.match(html, /var favs = mode === "live" \? cleanFavs\(loadFavs\(\), keys\) : \[\];/);
  assert.match(html, /if \(mode === "live"\) \{\s*var on = favs/);
  assert.match(html, /<section class="favs" id="favs"[^>]*hidden>/);
  assert.match(html, /You can pin 4 favorites\. Tap a gold star to unpin one first\./);
});

test("layout: the Live/Test switch sits below the games, above Sign out", () => {
  const body = html.slice(html.indexOf("<body>"));
  const grid = body.indexOf('id="grid"');
  const seg = body.indexOf('class="seg"');
  const signout = body.indexOf('class="signout"');
  assert.ok(grid !== -1 && seg !== -1 && signout !== -1);
  assert.ok(grid < seg && seg < signout, "order should be games, switch, sign out");
  assert.ok(body.indexOf('id="favs"') < grid, "favorites row goes above the games");
});
