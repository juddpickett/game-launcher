// scripts/build-arcade.mjs: copies each game into its folder, fixes root addresses, and stops on problems.
// Uses small made-up game repos in a temp folder (no GitHub access needed). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { build, parseArgs, rootAddresses, localLinks, prefixHeaders } from "../scripts/build-arcade.mjs";

function write(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

function fixture(over) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arcade-"));
  const src = path.join(tmp, "src");
  write(path.join(src, "alpha"), Object.assign({
    "package.json": '{"version":"1.2.3"}',
    "README.md": "not published",
    "site/index.html": '<!doctype html><link rel="stylesheet" href="css/a.css"><script src="js/app.js"></script><img src="img/logo.png">',
    "site/css/a.css": "body{background:url(../img/bg.png)} .x{background:url(\"data:image/svg+xml,<svg fill='url(%23g)'/>\")}",
    "site/img/logo.png": "png", "site/img/bg.png": "png",
    "site/js/app.js": "fetch('/gate/room-pass?room=' + code); var u = 'https://unpkg.com/x.js';",
    "site/_headers": "/*\n  Content-Security-Policy: script-src 'self'",
    "site/NOTES.md": "not published",
    "netlify/functions/api.mjs": "import { functionAllowed } from '../lib/gate-game.js';\nimport { readEnv } from '../lib/gate-core.js';\nimport cfg from '../lib/gate-config.js';\nexport default async (req, context) => { if (!(await functionAllowed(req, context, cfg, readEnv))) return new Response('no', { status: 401 }); const u = new URL(req.url); return new Response(u.pathname + '|' + new URL('/words.txt', u.origin).pathname); };\nexport const config = { path: '/api/*' };\n",
    "netlify/lib/gate-game.js": "old gate", "netlify/lib/helper.mjs": "export const x = 1;", "netlify/lib/nested/mod.mjs": "export const y = 2;"
  }, (over && over.alpha) || {}));
  write(path.join(src, "beta"), Object.assign({
    "index.html": '<!doctype html><script src="js/b.js"></script><a href="level2/index.html">next</a>',
    "js/b.js": "localStorage.setItem('beta', 1);",
    "level2/index.html": '<!doctype html><script src="../js/b.js"></script>',
    "level2/SPEC.md": "no",
    "prototypes/old.html": "not included",
    "tests/t.js": "no"
  }, (over && over.beta) || {}));
  const manifest = {
    games: [
      { slug: "alpha", name: "Alpha", live: true, repo: "alpha", ref: "main", dir: "site", rooms: true, roomRe: "^[A-Z]{5}$", api: { paths: ["/api/*"] },
        fixes: [
          { file: "js/app.js", from: "fetch('/gate/room-pass?room=", to: "fetch('gate/room-pass?room=", count: 1 },
          { file: "@api", from: "new URL('/words.txt', u.origin)", to: "new URL('/alpha/words.txt', u.origin)", count: 1 }
        ] },
      { slug: "beta", name: "Beta", repo: "beta", ref: "main", dir: "", include: ["index.html", "js", "level2"], rooms: false, roomRe: "^$" }
    ]
  };
  if (over && over.manifest) over.manifest(manifest);
  const mf = path.join(tmp, "arcade.json");
  fs.writeFileSync(mf, JSON.stringify(manifest));
  return { tmp, src, mf, out: path.join(tmp, "build") };
}

test("builds each game into its folder, without docs, tests or the old gate, with fixes applied", async () => {
  const f = fixture();
  const res = build({ src: f.src, out: f.out, manifest: f.mf, cache: path.join(f.tmp, "cache") });
  assert.deepEqual(res.problems, []);
  const site = path.join(f.out, "site");
  for (const p of ["alpha/index.html", "alpha/css/a.css", "alpha/img/bg.png", "alpha/js/app.js", "beta/index.html", "beta/js/b.js", "beta/level2/index.html", "index.html", "games.json", "arcade-build.json"]) {
    assert.ok(fs.existsSync(path.join(site, p)), p);
  }
  for (const p of ["alpha/NOTES.md", "alpha/_headers", "beta/level2/SPEC.md", "beta/prototypes", "beta/tests"]) assert.ok(!fs.existsSync(path.join(site, p)), p);
  assert.match(fs.readFileSync(path.join(site, "alpha/js/app.js"), "utf8"), /fetch\('gate\/room-pass\?room='/);
  assert.equal(fs.readFileSync(path.join(site, "_headers"), "utf8").includes("/alpha/*\n  Content-Security-Policy: script-src 'self'"), true);
  const info = JSON.parse(fs.readFileSync(path.join(site, "arcade-build.json"), "utf8"));
  assert.deepEqual(info.games.map((g) => [g.slug, g.version, g.live]), [["alpha", "1.2.3", true], ["beta", "", false]]);
  // the launcher's own gate and the site settings come along
  assert.ok(fs.existsSync(path.join(f.out, "netlify/edge-functions/gate.js")));
  assert.ok(fs.existsSync(path.join(f.out, "arcade.json")));
  assert.match(fs.readFileSync(path.join(f.out, "netlify.toml"), "utf8"), /directory = "netlify\/functions"/);
});

test("a game's function answers at /<game>/api/..., sees its old address, and checks the launcher's cookies", async () => {
  const f = fixture();
  build({ src: f.src, out: f.out, manifest: f.mf, cache: path.join(f.tmp, "cache") });
  const wrapper = path.join(f.out, "netlify/functions/alpha-api.mjs");
  const mod = await import(wrapper);
  assert.deepEqual(mod.config, { path: ["/alpha/api/*"] });
  const open = await mod.default(new Request("https://x.netlify.app/alpha/api/check?w=A"), { deploy: { context: "deploy-preview" } });
  assert.equal(await open.text(), "/api/check|/alpha/words.txt");
  const live = await mod.default(new Request("https://x.netlify.app/alpha/api/check"), { deploy: { context: "production" } });
  assert.equal(live.status, 401);
  const lib = path.join(f.out, "netlify/games/alpha/lib");
  assert.ok(fs.existsSync(path.join(lib, "helper.mjs")));
  assert.ok(fs.existsSync(path.join(lib, "nested/mod.mjs")), "lib subfolders must be copied (Reversal Gold's handler lives in one)");
  assert.doesNotMatch(fs.readFileSync(path.join(lib, "gate-game.js"), "utf8"), /old gate/);
});

test("stops on a missing linked file, an address at the site root, or a fix that no longer matches", () => {
  const f = fixture({
    alpha: { "site/js/app.js": "fetch('/gate/room-pass?room=' + c); fetch('/gate/room-pass?room=' + d);" },
    beta: { "index.html": '<!doctype html><script src="js/b.js"></script><img src="art/missing.png"><img src="/abs.png">' }
  });
  const res = build({ src: f.src, out: f.out, manifest: f.mf, cache: path.join(f.tmp, "cache") });
  const all = res.problems.join("\n");
  assert.match(all, /alpha: fix in js\/app\.js expected .* 1 time\(s\), found 2/);
  assert.match(all, /beta: .*links to a missing file: art\/missing\.png/);
  assert.match(all, /beta: beta\/index\.html:1 an attribute that starts at the site root/);
});

test("stops when an include is missing or a game has no index.html", () => {
  const f = fixture({ manifest: (m) => { m.games[1].include.push("audio"); m.games[0].dir = "nothere"; } });
  assert.throws(() => build({ src: f.src, out: f.out, manifest: f.mf }), /ENOENT|no such file/);
  const g = fixture({ manifest: (m) => { m.games[1].include = ["js"]; m.games[1].include.push("audio"); } });
  const res = build({ src: g.src, out: g.out, manifest: g.mf });
  assert.match(res.problems.join("\n"), /beta: "audio" \(in include\) is missing/);
  assert.match(res.problems.join("\n"), /beta: no index\.html/);
});

test("root-address and link finders", () => {
  assert.deepEqual(rootAddresses("fetch('api/x'); src=\"js/a.js\" href='//cdn.x/y' url(img/a.png)"), []);
  const hits = rootAddresses("fetch('/api/x')\n<img src=\"/a.png\">\nurl(/b.png)\nvar s = '/gate/room-pass';\nlocation.href = '/home';");
  assert.equal(hits.length, 7); // fetch(/api) and location.href each match two patterns: flagged twice, never missed
  assert.deepEqual(localLinks('<script src="a.js?v=2"></script><a href="https://x.y/z">x</a><a href="#top">t</a><img src="data:image/png;base64,AA"><link href="c/d.css">', "html"), ["a.js", "c/d.css"]);
  assert.deepEqual(localLinks("a{background:url('../i/x.png')} b{fill:url(%23g)}", "css"), ["../i/x.png"]);
  // v2.1.4: Bible 9s v0.4.1's debug page draws pictures with canvas.toDataURL('image/png'); that isn't a link.
  assert.deepEqual(localLinks("<script>img.src = c.toDataURL('image/png'); x.style.background = 'url(a.png)';</script>", "html"), ["a.png"]);
  assert.equal(prefixHeaders("/*\n  Cache-Control: no-cache\n/js/*\n  X: y", "game"), "/game/*\n  Cache-Control: no-cache\n/game/js/*\n  X: y");
});

test("the real arcade.json: every game's files would be copied from a folder that exists in its repo layout", () => {
  const m = JSON.parse(fs.readFileSync(new URL("../arcade.json", import.meta.url), "utf8"));
  for (const g of m.games) {
    assert.ok(g.dir === "" ? Array.isArray(g.include) && g.include.indexOf("index.html") !== -1 : !g.include, g.slug + ": root games list what to include; folder games copy the folder");
    if (g.api) assert.ok(g.api.paths.every((p) => p.indexOf("/api/") === 0), g.slug);
  }
});

// v2.1.6: a --src clone with uncommitted changes, or on another branch than arcade.json says, stops the build.
test("--src: stops on a clone with uncommitted changes or on the wrong branch, unless --allow-dirty", () => {
  const f = fixture();
  const sh = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
  for (const repo of ["alpha", "beta"]) {
    const dir = path.join(f.src, repo);
    sh(["init", "-q", "-b", "main"], dir);
    sh(["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], dir);
    sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "start"], dir);
  }
  const clean = build({ src: f.src, out: f.out, manifest: f.mf });
  assert.deepEqual(clean.problems, []);
  fs.writeFileSync(path.join(f.src, "alpha", "site", "js", "app.js"), "fetch('/gate/room-pass?room=' + code); // edited");
  sh(["checkout", "-q", "-b", "other"], path.join(f.src, "beta"));
  const res = build({ src: f.src, out: f.out, manifest: f.mf });
  const all = res.problems.join("\n");
  assert.match(all, /alpha: the clone in --src doesn't match a commit on main \(has uncommitted changes\)/);
  assert.match(all, /beta: the clone in --src doesn't match a commit on main \(on branch other, arcade.json says main\)/);
  const allowed = build({ src: f.src, out: f.out, manifest: f.mf, allowDirty: true });
  assert.deepEqual(allowed.problems, []);
  assert.deepEqual(allowed.report.find((r) => r.slug === "alpha").notes, ["has uncommitted changes"]);
  assert.equal(parseArgs(["--allow-dirty"]).allowDirty, true);
});

// v2.2.11: Gearfall v0.3.1's pages link icon.png and apple-touch-icon.png, and src/art.js
// loads pictures from art/. The include list has to name those, or the link check stops the build
// and the art folder never ships.
test("include copies linked icons and a nested art folder (Gearfall)", () => {
  const pages = {
    "index.html": '<!doctype html><link rel="icon" href="icon.png" type="image/png"><link rel="apple-touch-icon" href="apple-touch-icon.png"><link rel="stylesheet" href="style.css"><script type="module" src="src/main.js"></script>',
    "debug.html": '<!doctype html><link rel="icon" href="icon.png"><link rel="apple-touch-icon" href="apple-touch-icon.png"><link rel="stylesheet" href="style.css">',
    "style.css": "body{background:#1d2228}",
    "icon.svg": "<svg></svg>",
    "icon.png": "png-icon",
    "apple-touch-icon.png": "png-touch",
    "src/main.js": "import './art.js';",
    "src/art.js": "export const ART = { stand: 'art/heroes/juno-stand.webp' };",
    "art/heroes/juno-stand.webp": "webp-hero",
    "art/world1/w1-sky.webp": "webp-sky",
    "art/ending/game-over.webp": "webp-end",
    "tools/make-art.py": "not published",
    "README.md": "not published"
  };
  const old = fixture({
    beta: pages,
    manifest: (m) => { m.games[1].include = ["index.html", "debug.html", "style.css", "icon.svg", "src"]; }
  });
  const broken = build({ src: old.src, out: old.out, manifest: old.mf, cache: path.join(old.tmp, "cache") });
  const problems = broken.problems.join("\n");
  assert.match(problems, /beta: .*links to a missing file: icon\.png/);
  assert.match(problems, /beta: .*links to a missing file: apple-touch-icon\.png/);
  assert.ok(!fs.existsSync(path.join(old.out, "site", "beta", "art")), "the old include list leaves art out");

  const fixed = fixture({
    beta: pages,
    manifest: (m) => { m.games[1].include = ["index.html", "debug.html", "style.css", "icon.svg", "icon.png", "apple-touch-icon.png", "src", "art"]; }
  });
  const res = build({ src: fixed.src, out: fixed.out, manifest: fixed.mf, cache: path.join(fixed.tmp, "cache") });
  assert.deepEqual(res.problems, []);
  const site = path.join(fixed.out, "site", "beta");
  assert.equal(fs.readFileSync(path.join(site, "icon.png"), "utf8"), "png-icon");
  assert.equal(fs.readFileSync(path.join(site, "apple-touch-icon.png"), "utf8"), "png-touch");
  assert.equal(fs.readFileSync(path.join(site, "art/heroes/juno-stand.webp"), "utf8"), "webp-hero");
  assert.equal(fs.readFileSync(path.join(site, "art/world1/w1-sky.webp"), "utf8"), "webp-sky");
  assert.equal(fs.readFileSync(path.join(site, "art/ending/game-over.webp"), "utf8"), "webp-end");
  assert.ok(fs.existsSync(path.join(site, "src/art.js")));
  assert.ok(!fs.existsSync(path.join(site, "tools")));
  assert.ok(!fs.existsSync(path.join(site, "README.md")));
});

// v2.2.11: Shovel Guy's latest-build handoff is a temp folder whose top level is only site/,
// with package.json (0.1.1) inside it. versionOf used to read only the source root.
// A repo-root package.json still wins, so other games keep the version they already report.
// sha stays empty when that handoff is not a git checkout; a real checkout still records one.
test("version comes from package.json inside the published folder when the source root has none (Shovel Guy)", () => {
  const f = fixture({ alpha: { "site/package.json": '{"version":"9.9.9"}' } });
  write(path.join(f.src, "shovel"), {
    "site/package.json": '{"version":"0.1.1"}',
    "site/index.html": "<!doctype html><title>Shovel Guy</title>",
    "site/assets/app.js": "/* built */"
  });
  const manifest = JSON.parse(fs.readFileSync(f.mf, "utf8"));
  manifest.games.push({ slug: "shovel-guy", name: "Shovel Guy", live: true, repo: "shovel", ref: "main", dir: "site", rooms: false, roomRe: "^$" });
  fs.writeFileSync(f.mf, JSON.stringify(manifest));
  const sh = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const alpha = path.join(f.src, "alpha");
  sh(["init", "-q", "-b", "main"], alpha);
  sh(["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], alpha);
  sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "start"], alpha);
  const res = build({ src: f.src, out: f.out, manifest: f.mf, cache: path.join(f.tmp, "cache") });
  assert.deepEqual(res.problems, []);
  const by = Object.fromEntries(res.report.map((r) => [r.slug, r]));
  assert.equal(by.alpha.version, "1.2.3");
  assert.equal(by.beta.version, "");
  assert.equal(by["shovel-guy"].version, "0.1.1");
  assert.ok(by.alpha.sha);
  assert.equal(by["shovel-guy"].sha, "");
  const info = JSON.parse(fs.readFileSync(path.join(f.out, "site", "arcade-build.json"), "utf8"));
  const row = info.games.find((g) => g.slug === "shovel-guy");
  assert.equal(row.version, "0.1.1");
  assert.equal(row.sha, "");
});
