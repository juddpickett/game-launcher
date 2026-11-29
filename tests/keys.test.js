import { test } from "node:test";
import assert from "node:assert/strict";
import { makePair, makeSecret, envSetCommand, describe, contextsFor } from "../scripts/gate-keys.mjs";
import { signPass, verifyPass } from "../netlify/lib/gate-core.js";

test("key script makes a working pair (Ed25519 and P-256)", async () => {
  for (const alg of ["ed25519", "p256"]) {
    const k = await makePair(alg);
    assert.equal(JSON.parse(k.pub).d, undefined, "public key has no private part");
    const t = await signPass(k.priv, { g: "a" });
    assert.deepEqual(await verifyPass(k.pub, t), { g: "a" });
  }
});

test("key script never shows a key", () => {
  const s = makeSecret();
  assert.ok(s.length >= 40);
  const cmd = envSetCommand("a746b999-aebf-466c-8a33-91bba2f83b9a", "ROOM_KEY", s, contextsFor("production"));
  assert.equal(describe(cmd, s).includes(s), false);
  assert.deepEqual(contextsFor("preview"), ["deploy-preview", "branch-deploy"]);
  assert.throws(() => contextsFor("all"));
  assert.throws(() => envSetCommand("word-duel-47c7fc", "ROOM_KEY", s, ["production"]));
});
