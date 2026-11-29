// Test helpers: make throwaway key pairs (never real keys).
import { webcrypto } from "node:crypto";

export async function makeKeyPair(alg) {
  const params = alg === "p256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
  const kp = await webcrypto.subtle.generateKey(params, true, ["sign", "verify"]);
  const priv = await webcrypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = await webcrypto.subtle.exportKey("jwk", kp.publicKey);
  return { priv: JSON.stringify(priv), pub: JSON.stringify(pub) };
}

export function randomKey() {
  const a = new Uint8Array(32);
  webcrypto.getRandomValues(a);
  return Buffer.from(a).toString("base64url");
}
