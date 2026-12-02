#!/usr/bin/env node
// Copies a game's saved data (a Netlify Blobs store) from its old site to the single site, with the Netlify CLI.
// Needed once for Reversal's player tallies (store "othello-tallies"): a game's function on the single site reads the
// launcher site's stores, which start empty. Copies; deletes nothing. Costs no deploy.
//
//   node scripts/move-blobs.mjs --store othello-tallies --from 9eb09161-74a0-4676-8040-92aee705bb0e --dry-run
//   node scripts/move-blobs.mjs --store othello-tallies --from 9eb09161-74a0-4676-8040-92aee705bb0e
//
//   --to <site id>   default: the launcher site a746b999-aebf-466c-8a33-91bba2f83b9a
//   --overwrite      replace keys that already exist on the new site (default: keep them)
// Values never print (player names and tallies stay off the screen and out of logs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const LAUNCHER = "a746b999-aebf-466c-8a33-91bba2f83b9a";

function args(argv) {
  const o = { to: LAUNCHER };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--overwrite") o.overwrite = true;
    else if (a.startsWith("--")) o[a.slice(2)] = argv[++i];
  }
  if (!o.store || !/^[a-z0-9-]+$/.test(o.store)) throw new Error("--store <name> is required");
  if (!o.from || !/^[0-9a-f-]{36}$/.test(o.from) || !/^[0-9a-f-]{36}$/.test(o.to)) throw new Error("--from <old site id> is required (and --to must be a site id)");
  if (o.from === o.to) throw new Error("--from and --to are the same site");
  return o;
}

function cli(site, cliArgs, opts) {
  return execFileSync("netlify", cliArgs, Object.assign({ env: Object.assign({}, process.env, { NETLIFY_SITE_ID: site }), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }, opts || {}));
}

function keys(site, store) {
  const out = JSON.parse(cli(site, ["blobs:list", store, "--json"]) || "[]");
  const list = Array.isArray(out) ? out : (out && Array.isArray(out.blobs) ? out.blobs : []);
  return list.map((b) => (typeof b === "string" ? b : b.key)).filter(Boolean);
}

const o = args(process.argv.slice(2));
const from = keys(o.from, o.store);
const there = new Set(o.dryRun ? [] : keys(o.to, o.store));
console.log(`${o.store}: ${from.length} key(s) on the old site; ${there.size} already on the new one.`);
if (o.dryRun) { console.log("Dry run: nothing copied."); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blobs-"));
let copied = 0, kept = 0;
try {
  for (const key of from) {
    if (there.has(key) && !o.overwrite) { kept++; continue; }
    const file = path.join(tmp, "value");
    cli(o.from, ["blobs:get", o.store, key, "--output", file]);
    cli(o.to, ["blobs:set", o.store, key, "--input", file, "--force"]);
    copied++;
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`Copied ${copied}, kept ${kept} that were already there. The old site's data is untouched.`);
