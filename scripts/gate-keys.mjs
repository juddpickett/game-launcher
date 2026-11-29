#!/usr/bin/env node
// gate v2.0 key setup. Makes keys on this computer and writes them straight to Netlify settings
// with the Netlify CLI (you must be logged in: `netlify login`). It never prints a key.
//
//   Launcher pass keys (private key on the launcher, public key on each gated game):
//     node scripts/gate-keys.mjs pair --context production \
//       --launcher a746b999-aebf-466c-8a33-91bba2f83b9a --games <game site id>,<game site id>
//
//   A random secret for one site (GATE_COOKIE_KEY on every gated game, ROOM_KEY on online games):
//     node scripts/gate-keys.mjs secret --name GATE_COOKIE_KEY --context production --site <game site id>
//
//   --context production            live only
//   --context preview               deploy previews and branch deploys only (CLI drafts are both kinds)
//   --alg p256                      use ECDSA P-256 instead of Ed25519 (only if /gate/crypto-check says no Ed25519)
//   --dry-run                       show the commands it would run, with keys hidden
//
// Run "pair" again with the same games whenever a game is added, so every game has the same public key.
// (Running it makes a NEW pair: every game listed gets the new public key, and anyone not listed stops working.)
import { webcrypto } from "node:crypto";
import { execFileSync } from "node:child_process";

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (k === "dry-run") out.dryRun = true;
      else out[k] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

export function contextsFor(name) {
  if (name === "production") return ["production"];
  if (name === "preview") return ["deploy-preview", "branch-deploy"];
  throw new Error("--context must be production or preview");
}

export async function makePair(alg) {
  const params = alg === "p256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
  const kp = await webcrypto.subtle.generateKey(params, true, ["sign", "verify"]);
  const priv = await webcrypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = await webcrypto.subtle.exportKey("jwk", kp.publicKey);
  const clean = (j, withD) => { const o = { kty: j.kty, crv: j.crv, x: j.x }; if (j.y) o.y = j.y; if (withD) o.d = j.d; return o; };
  return { priv: JSON.stringify(clean(priv, true)), pub: JSON.stringify(clean(pub, false)) };
}

export function makeSecret() {
  const a = new Uint8Array(32);
  webcrypto.getRandomValues(a);
  return Buffer.from(a).toString("base64url");
}

// One `netlify env:set` call. The site is chosen with NETLIFY_SITE_ID, which the CLI reads.
export function envSetCommand(siteId, name, value, contexts) {
  if (!/^[0-9a-f-]{36}$/.test(siteId)) throw new Error("site ids look like a746b999-aebf-466c-8a33-91bba2f83b9a");
  return { file: "netlify", argv: ["env:set", name, value, "--context", ...contexts, "--force"], env: { NETLIFY_SITE_ID: siteId } };
}

export function describe(cmd, hiddenValue) {
  return "NETLIFY_SITE_ID=" + cmd.env.NETLIFY_SITE_ID + " netlify " + cmd.argv.map((a) => (a === hiddenValue ? "<hidden>" : a)).join(" ");
}

function run(cmd, value, dryRun) {
  console.log((dryRun ? "[dry run] " : "") + describe(cmd, value));
  if (dryRun) return;
  execFileSync(cmd.file, cmd.argv, { stdio: ["ignore", "ignore", "inherit"], env: Object.assign({}, process.env, cmd.env) });
}

async function main() {
  const a = args(process.argv.slice(2));
  const mode = a._[0];
  const contexts = contextsFor(a.context);
  if (mode === "pair") {
    if (!a.launcher || !a.games) throw new Error("pair needs --launcher <site id> and --games <id,id>");
    const k = await makePair(a.alg);
    run(envSetCommand(a.launcher, "GATE_SIGNING_KEY", k.priv, contexts), k.priv, a.dryRun);
    for (const g of a.games.split(",").map((s) => s.trim()).filter(Boolean)) {
      run(envSetCommand(g, "GATE_PUBLIC_KEY", k.pub, contexts), k.pub, a.dryRun);
    }
    console.log("Done. Redeploy each site (a free draft for preview keys) so it reads the new settings.");
    return;
  }
  if (mode === "secret") {
    if (!/^(GATE_COOKIE_KEY|ROOM_KEY)$/.test(a.name || "")) throw new Error("--name must be GATE_COOKIE_KEY or ROOM_KEY");
    if (!a.site) throw new Error("secret needs --site <site id>");
    const s = makeSecret();
    run(envSetCommand(a.site, a.name, s, contexts), s, a.dryRun);
    console.log("Done. Redeploy the site so it reads the new setting.");
    return;
  }
  throw new Error("usage: gate-keys.mjs pair|secret ... (see the top of this file)");
}

if (import.meta.url === "file://" + process.argv[1]) {
  main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
}
