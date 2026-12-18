#!/usr/bin/env node
// Builds the single site: the launcher at / and every game in arcade.json in its own folder.
// Output: build/ (a complete Netlify project: site/ is published, netlify/ holds the gate and the games' functions).
//
//   node scripts/build-arcade.mjs                    clone each game's "ref" (needs GitHub access, like git clone)
//   node scripts/build-arcade.mjs --src ~/code       use your existing clones in ~/code/<repo> instead (as they are now)
//                                                    (stops if a clone has uncommitted changes or is on another branch
//                                                    than arcade.json says; add --allow-dirty to build it anyway, for a
//                                                    draft only: a live publish should always match a commit)
//   node scripts/build-arcade.mjs --only word-duel   build just some games (comma list), handy while testing
//
// Then, from build/:   netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir site            (free draft)
//                      netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir site --prod     (live: 15 credits)
//
// It stops (and deploys nothing) if a game is missing a file it links to, if a fix in arcade.json no longer
// matches the game's code, or if a game still points at the site root ("/api/...", src="/js/..."), which would
// break inside a folder. Run `npm ci` once at the repo root first (the gate uses @netlify/blobs).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "juddpickett";

// ---------- small helpers ----------
export function parseArgs(argv) {
  const o = { out: path.join(ROOT, "build"), cache: path.join(ROOT, ".arcade-cache") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--src") o.src = path.resolve(argv[++i].replace(/^~(?=\/|$)/, process.env.HOME || "~"));
    else if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--only") o.only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--manifest") o.manifest = path.resolve(argv[++i]);
    else if (a === "--no-launcher") o.noLauncher = true;
    else if (a === "--allow-dirty") o.allowDirty = true;
    else throw new Error("unknown option " + a);
  }
  return o;
}

const SKIP_NAMES = new Set(["node_modules", "tests", "test", "netlify", "package.json", "package-lock.json", "deno.lock", "_redirects"]);
function skip(name) {
  return name.startsWith(".") || name.endsWith(".md") || SKIP_NAMES.has(name);
}

function copyTree(from, to, files) {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from).sort()) {
      if (skip(name) || name === "_headers") continue;
      copyTree(path.join(from, name), path.join(to, name), files);
    }
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    files.push(to);
  }
}

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// ---------- getting each game's files ----------
function sourceFor(g, opts) {
  if (opts.src) {
    const dir = path.join(opts.src, g.repo);
    if (!fs.existsSync(dir)) throw new Error(`${g.slug}: no clone at ${dir}`);
    let sha = "", branch = "", dirty = false;
    try { sha = git(["rev-parse", "--short", "HEAD"], dir); branch = git(["rev-parse", "--abbrev-ref", "HEAD"], dir); dirty = git(["status", "--porcelain"], dir) !== ""; } catch (e) { /* not a git folder: fine for tests */ }
    const notes = [];
    if (branch && branch !== g.ref) notes.push(`on branch ${branch}, arcade.json says ${g.ref}`);
    if (dirty) notes.push("has uncommitted changes");
    return { dir, sha, notes };
  }
  const dir = path.join(opts.cache, g.repo);
  const url = `https://github.com/${OWNER}/${g.repo}.git`;
  if (fs.existsSync(path.join(dir, ".git"))) {
    git(["fetch", "--depth", "1", "origin", g.ref], dir);
    git(["checkout", "-q", "-f", "FETCH_HEAD"], dir);
  } else {
    fs.mkdirSync(opts.cache, { recursive: true });
    git(["clone", "-q", "--depth", "1", "--branch", g.ref, url, dir], opts.cache);
  }
  return { dir, sha: git(["rev-parse", "--short", "HEAD"], dir), notes: [] };
}

// ---------- checks ----------
// Addresses that start at the site root break once a game lives in a folder.
const ROOT_PATTERNS = [
  { re: /\b(?:src|href|action|poster|data)\s*=\s*["']\/(?!\/)[^"']*/g, what: "an attribute that starts at the site root" },
  { re: /url\(\s*["']?\/(?!\/)[^)"']*/g, what: "a CSS url() that starts at the site root" },
  { re: /fetch\(\s*["'`]\/(?!\/)[^"'`]*/g, what: "a fetch() that starts at the site root" },
  { re: /["'`]\/(?:api|gate|\.netlify)\/[^"'`]*/g, what: "an /api or /gate address that starts at the site root" },
  { re: /location\.(?:href|pathname)\s*=\s*["'`]\/(?!\/)[^"'`]*/g, what: "a page change to the site root" },
  { re: /location\.(?:assign|replace)\(\s*["'`]\/(?!\/)[^"'`]*/g, what: "a page change to the site root" },
  { re: /serviceWorker\.register\(\s*["'`]\/(?!\/)[^"'`]*/g, what: "a service worker at the site root" }
];

export function rootAddresses(text) {
  const hits = [];
  for (const p of ROOT_PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      const line = text.slice(0, m.index).split("\n").length;
      hits.push({ line, snippet: m[0].slice(0, 80), what: p.what });
    }
  }
  return hits;
}

// Local files an HTML or CSS file links to (not http:, data:, #..., protocol-relative, or template strings).
export function localLinks(text, kind) {
  const out = [];
  const add = (u) => {
    if (!u || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|%23|\{|\$)/i.test(u) || u.indexOf("${") !== -1 || u.indexOf("'+") !== -1 || u.indexOf("\" +") !== -1) return;
    const clean = u.split(/[?#]/)[0];
    if (clean) out.push(clean);
  };
  if (kind === "html") {
    const re = /<(?:script|img|link|source|audio|video|iframe|a)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
    let m; while ((m = re.exec(text))) add(m[1].trim());
  }
  // A CSS url(...), not a script call that ends in "url(" like canvas.toDataURL('image/png') (case-insensitive match).
  const css = /(?<![\w$.])url\(\s*["']?([^)"']+)["']?\s*\)/gi;
  let m; while ((m = css.exec(text))) add(m[1].trim());
  return out;
}

function applyFixes(g, gameOut, fnFile) {
  for (const f of g.fixes || []) {
    const file = f.file === "@api" ? fnFile : path.join(gameOut, f.file);
    if (!file || !fs.existsSync(file)) throw new Error(`${g.slug}: fix for ${f.file}: file not found`);
    const text = fs.readFileSync(file, "utf8");
    const n = text.split(f.from).length - 1;
    if (n !== f.count) throw new Error(`${g.slug}: fix in ${f.file} expected "${f.from}" ${f.count} time(s), found ${n}. The game's code changed: update arcade.json.`);
    fs.writeFileSync(file, text.split(f.from).join(f.to));
  }
}

// _headers from a game folder: same rules, paths moved under the game's folder.
export function prefixHeaders(text, slug) {
  return text.split(/\r?\n/).map((line) => (/^\//.test(line) ? "/" + slug + (line === "/*" ? "/*" : line) : line)).join("\n").trim();
}

// ---------- functions ----------
// Copy a game's netlify/lib, including folders (Reversal Gold keeps its handler in netlify/lib/reversal-gold/).
// The game's own gate-* files are skipped; the launcher writes those below.
function copyLibTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from).sort()) {
    if (/^gate-/.test(name) || name === "package.json") continue;
    const src = path.join(from, name), dest = path.join(to, name);
    if (fs.statSync(src).isDirectory()) copyLibTree(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

function writeFunction(g, srcDir, out) {
  const gameFn = path.join(out, "netlify", "games", g.slug);
  const srcFn = path.join(srcDir, "netlify", "functions", "api.mjs");
  if (!fs.existsSync(srcFn)) throw new Error(`${g.slug}: arcade.json lists an api, but ${g.repo} has no netlify/functions/api.mjs`);
  fs.mkdirSync(path.join(gameFn, "functions"), { recursive: true });
  fs.mkdirSync(path.join(gameFn, "lib"), { recursive: true });
  fs.copyFileSync(srcFn, path.join(gameFn, "functions", "api.mjs"));
  const srcLib = path.join(srcDir, "netlify", "lib");
  if (fs.existsSync(srcLib)) copyLibTree(srcLib, path.join(gameFn, "lib"));
  // The game's function imports its gate as ../lib/gate-*.js; on the single site those check the launcher's cookies.
  const entry = { slug: g.slug, name: g.name, rooms: !!g.rooms, roomRe: g.roomRe };
  fs.copyFileSync(path.join(ROOT, "netlify", "lib", "gate-core.js"), path.join(gameFn, "lib", "gate-core.js"));
  fs.writeFileSync(path.join(gameFn, "lib", "gate-config.js"), `// Generated by scripts/build-arcade.mjs. Not secret.\nexport default ${JSON.stringify(entry)};\n`);
  fs.writeFileSync(path.join(gameFn, "lib", "gate-game.js"),
`// Generated by scripts/build-arcade.mjs: on the single site, the launcher cookie (or a room cookie for this game) opens its /api.
import { arcadeFunctionAllowed } from "../../../lib/arcade-fn.js";
import { arcadeGames } from "../../../lib/arcade.js";
const game = arcadeGames({ games: [${JSON.stringify(entry)}] })[${JSON.stringify(g.slug)}];
export async function functionAllowed(request, context, cfg, env, nowMs) {
  return arcadeFunctionAllowed(request, context, game, env, nowMs);
}
`);
  const paths = (g.api.paths || []).map((p) => "/" + g.slug + p);
  fs.writeFileSync(path.join(out, "netlify", "functions", g.slug + "-api.mjs"),
`// Generated by scripts/build-arcade.mjs from ${g.repo}. Do not edit: change the game's repo or arcade.json.
// The game's own function answers; it sees the address without the folder, as on its old site.
import inner from "../games/${g.slug}/functions/api.mjs";
const PREFIX = ${JSON.stringify("/" + g.slug)};
export default async (req, context) => {
  const u = new URL(req.url);
  if (u.pathname.indexOf(PREFIX + "/") === 0) u.pathname = u.pathname.slice(PREFIX.length);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  return inner(new Request(u, { method: req.method, headers: req.headers, body }), context);
};
export const config = { path: ${JSON.stringify(paths)} };
`);
  return path.join(gameFn, "functions", "api.mjs");
}

// Version label for a game's card. A repo root package.json wins, so games that already
// report a version keep it. A latest-build copy of a Vite game (Shovel Guy) is only a site/
// folder, with package.json inside that folder and no version meta tag on the built page.
function versionOf(srcDir, fromDir, gameOut) {
  const files = [path.join(srcDir, "package.json")];
  if (path.resolve(fromDir) !== path.resolve(srcDir)) files.push(path.join(fromDir, "package.json"));
  for (const file of files) {
    try { const v = JSON.parse(fs.readFileSync(file, "utf8")).version; if (v) return v; } catch (e) { /* none */ }
  }
  try { const m = /<meta name="version" content="([^"]+)"/.exec(fs.readFileSync(path.join(gameOut, "index.html"), "utf8")); if (m) return m[1]; } catch (e) { /* none */ }
  return "";
}

// ---------- the build ----------
export function build(opts) {
  const manifest = JSON.parse(fs.readFileSync(opts.manifest || path.join(ROOT, "arcade.json"), "utf8"));
  const games = manifest.games.filter((g) => !opts.only || opts.only.indexOf(g.slug) !== -1);
  if (opts.only && games.length !== opts.only.length) throw new Error("--only: unknown game in " + opts.only.join(","));
  const out = opts.out, site = path.join(out, "site");
  fs.rmSync(out, { recursive: true, force: true });
  for (const d of ["site", "netlify/edge-functions", "netlify/functions", "netlify/lib", "netlify/games"]) fs.mkdirSync(path.join(out, d), { recursive: true });

  // The launcher: page, list, icons, gate.
  if (!opts.noLauncher) {
    for (const f of ["index.html", "favicon.svg", "games.json", "img"]) copyTree(path.join(ROOT, f), path.join(site, f), []);
    for (const d of ["edge-functions", "lib"]) for (const f of fs.readdirSync(path.join(ROOT, "netlify", d))) fs.copyFileSync(path.join(ROOT, "netlify", d, f), path.join(out, "netlify", d, f));
    fs.copyFileSync(path.join(ROOT, "games.json"), path.join(out, "games.json"));
    fs.copyFileSync(opts.manifest || path.join(ROOT, "arcade.json"), path.join(out, "arcade.json"));
    fs.copyFileSync(path.join(ROOT, "netlify.toml"), path.join(out, "netlify.toml"));
    fs.appendFileSync(path.join(out, "netlify.toml"), `\n# Single site (v2.0): the games' functions, written by scripts/build-arcade.mjs\n[functions]\n  directory = "netlify/functions"\n  node_bundler = "esbuild"\n`);
    fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "game-arcade-build", private: true, type: "module", dependencies: JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).dependencies }, null, 2) + "\n");
  }

  const report = [], problems = [], headers = [];
  for (const g of games) {
    const src = sourceFor(g, opts);
    // v2.1.6: a --src clone that doesn't match a commit on the right branch stops the build (a live publish
    // would match no commit). --allow-dirty turns this back into a NOTE, for drafts.
    if (src.notes.length && !opts.allowDirty) problems.push(`${g.slug}: the clone in --src doesn't match a commit on ${g.ref} (${src.notes.join("; ")}). Commit or switch branch first, or add --allow-dirty for a draft only`);
    const from = path.join(src.dir, g.dir || "");
    const gameOut = path.join(site, g.slug);
    const files = [];
    if (g.include) for (const name of g.include) {
      const p = path.join(from, name);
      if (!fs.existsSync(p)) { problems.push(`${g.slug}: "${name}" (in include) is missing`); continue; }
      copyTree(p, path.join(gameOut, name), files);
    }
    else copyTree(from, gameOut, files);
    if (!fs.existsSync(path.join(gameOut, "index.html"))) problems.push(`${g.slug}: no index.html`);
    if (fs.existsSync(path.join(from, "_redirects"))) problems.push(`${g.slug}: has a _redirects file; the single site doesn't support per-game redirects yet`);
    if (fs.existsSync(path.join(from, "_headers"))) headers.push("# " + g.name + "\n" + prefixHeaders(fs.readFileSync(path.join(from, "_headers"), "utf8"), g.slug));

    const fnFile = g.api ? writeFunction(g, src.dir, out) : null;
    try { applyFixes(g, gameOut, fnFile); } catch (e) { problems.push(e.message); }

    // Checks: nothing starting at the site root, and every linked file present.
    let bytes = 0;
    for (const f of files) {
      bytes += fs.statSync(f).size;
      const ext = path.extname(f).toLowerCase();
      if ([".html", ".htm", ".js", ".mjs", ".css"].indexOf(ext) === -1) continue;
      const text = fs.readFileSync(f, "utf8");
      const rel = path.relative(site, f);
      for (const h of rootAddresses(text)) problems.push(`${g.slug}: ${rel}:${h.line} ${h.what}: ${h.snippet}`);
      if (ext === ".js" || ext === ".mjs") continue;
      for (const link of localLinks(text, ext === ".css" ? "css" : "html")) {
        let target;
        try { target = path.join(path.dirname(f), decodeURI(link)); } catch (e) { target = path.join(path.dirname(f), link); }
        if (!target.startsWith(gameOut)) problems.push(`${g.slug}: ${rel} links outside the game's folder: ${link}`);
        else if (!fs.existsSync(target)) problems.push(`${g.slug}: ${rel} links to a missing file: ${link}`);
      }
    }
    report.push({ slug: g.slug, live: g.live === true, repo: g.repo, sha: src.sha, version: versionOf(src.dir, from, gameOut), files: files.length, mb: +(bytes / 1048576).toFixed(1), api: !!g.api, notes: src.notes });
  }
  if (headers.length) fs.writeFileSync(path.join(site, "_headers"), "# Written by scripts/build-arcade.mjs from each game's _headers (paths moved into the game's folder)\n\n" + headers.join("\n\n") + "\n");
  const info = { built: new Date().toISOString(), games: report.map(({ slug, live, repo, sha, version }) => ({ slug, live, repo, sha, version })) };
  fs.writeFileSync(path.join(site, "arcade-build.json"), JSON.stringify(info, null, 1) + "\n");
  return { report, problems, out };
}

// ---------- command line ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let res;
  try { res = build(parseArgs(process.argv.slice(2))); }
  catch (e) { console.error("STOPPED: " + e.message); process.exit(1); }
  for (const r of res.report) console.log(`${r.slug.padEnd(18)} ${(r.live ? "LIVE" : "draft only").padEnd(11)} ${String(r.version || "-").padEnd(9)} ${String(r.sha || "-").padEnd(8)} ${String(r.files).padStart(4)} files ${String(r.mb).padStart(6)} MB${r.api ? "  + api" : ""}${r.notes.length ? "  NOTE: " + r.notes.join("; ") : ""}`);
  if (res.problems.length) {
    console.error("\nSTOPPED: fix these before deploying (build/ is incomplete):\n  - " + res.problems.join("\n  - "));
    process.exit(1);
  }
  const live = res.report.filter((r) => r.live).length;
  console.log(`\nBUILD OK: ${res.report.length} games in ${path.relative(process.cwd(), res.out) || res.out}/site (${live} live; ${res.report.length - live} draft only: the live site keeps those closed)`);
  console.log("Draft (free):  cd build && netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir site");
}
