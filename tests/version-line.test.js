// v2.1.1: the launcher shows its own version on the last line of the page, read from the version meta tag.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("version line: meta tag and package.json agree", () => {
  const m = /<meta name="version" content="([^"]+)">/.exec(html);
  assert.ok(m, "version meta tag missing");
  assert.equal(m[1], pkg.version);
});

test("test tab does not invent a label when version and commit are both missing", () => {
  assert.equal(html.includes("newest build"), false);
  assert.match(html, /no test yet/);
  assert.match(html, /testInfo && testInfo\.version/);
  assert.match(html, /testInfo && testInfo\.sha/);
});

test("version line: sits after Sign out and is filled from the meta tag", () => {
  const signout = html.indexOf('<p class="signout">');
  const ver = html.indexOf('<p class="ver" id="ver"></p>');
  assert.ok(signout > 0 && ver > signout, "version line should come after Sign out");
  assert.ok(ver < html.indexOf("<script>"), "version line should be the last thing on the page before the script");
  assert.match(html, /querySelector\('meta\[name="version"\]'\)/);
  assert.match(html, /"Launcher v" \+ verTag\.content/);
});
