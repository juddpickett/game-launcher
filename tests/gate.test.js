import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COOKIE_NAME,
  PUBLIC_PATHS,
  MAX_AGE_SEC,
  isProduction,
  isPublicPath,
  timingSafeEqualBytes,
  passwordsMatch,
  passwordToken,
  cookieMatches,
  cookieHeader
} from "../netlify/edge-functions/_auth.js";
import gate, { config } from "../netlify/edge-functions/gate.js";

function ctx(deployContext, cookie) {
  return {
    deploy: { context: deployContext },
    cookies: { get: (name) => (name === COOKIE_NAME ? cookie : undefined) }
  };
}

function setEnv(value) {
  globalThis.Netlify = {
    env: { get: (key) => (key === "LAUNCHPAD_PASSWORD" ? value : undefined) }
  };
}

test("isProduction uses context.deploy.context", () => {
  assert.equal(isProduction({ deploy: { context: "production" } }), true);
  assert.equal(isProduction({ deploy: { context: "deploy-preview" } }), false);
  assert.equal(isProduction({ deploy: { context: "branch-deploy" } }), false);
  assert.equal(isProduction({ deploy: { context: "dev" } }), false);
  assert.equal(isProduction({}), false);
  assert.equal(isProduction(null), false);
});

test("public paths are only the image and favicon", () => {
  assert.equal(isPublicPath("/img/og-image.png"), true);
  assert.equal(isPublicPath("/favicon.svg"), true);
  assert.equal(isPublicPath("/"), false);
  assert.equal(isPublicPath("/games.json"), false);
  assert.equal(isPublicPath("/index.html"), false);
  assert.deepEqual(PUBLIC_PATHS, ["/img/og-image.png", "/favicon.svg"]);
});

test("timingSafeEqualBytes is constant-length-tolerant and exact", () => {
  assert.equal(timingSafeEqualBytes(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3)), true);
  assert.equal(timingSafeEqualBytes(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4)), false);
  assert.equal(timingSafeEqualBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 3)), false);
});

test("passwordsMatch is true only for the same non-empty password", async () => {
  assert.equal(await passwordsMatch("secret-ok", "secret-ok"), true);
  assert.equal(await passwordsMatch("secret-ok", "secret-no"), false);
  assert.equal(await passwordsMatch("", "secret-ok"), false);
  assert.equal(await passwordsMatch("secret-ok", ""), false);
  assert.equal(await passwordsMatch("", ""), false);
});

test("cookie holds an HMAC token, not the password", async () => {
  const token = await passwordToken("secret-ok");
  assert.equal(token.includes("secret-ok"), false);
  assert.equal(token.length, 64);
  assert.match(token, /^[0-9a-f]+$/);
  assert.equal(await cookieMatches(token, "secret-ok"), true);
  assert.equal(await cookieMatches(token, "secret-no"), false);
  assert.equal(await cookieMatches("zz", "secret-ok"), false);
  const header = cookieHeader(token);
  assert.match(header, new RegExp("^" + COOKIE_NAME + "=" + token));
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Path=\//);
  assert.match(header, new RegExp("Max-Age=" + MAX_AGE_SEC));
  assert.equal(MAX_AGE_SEC, 60 * 60 * 24 * 30);
});

test("gate bypasses non-production deploys even without a password", async () => {
  setEnv(undefined);
  assert.equal(await gate(new Request("https://example.com/"), ctx("deploy-preview")), undefined);
  assert.equal(await gate(new Request("https://example.com/"), ctx("branch-deploy")), undefined);
  assert.equal(await gate(new Request("https://example.com/"), ctx("dev")), undefined);
});

test("gate fails closed on production when the env var is unset", async () => {
  setEnv(undefined);
  const res = await gate(new Request("https://example.com/"), ctx("production"));
  assert.equal(res.status, 403);
  const body = await res.text();
  assert.match(body, /isn&#39;t set up yet/);
  assert.doesNotMatch(body, /name="password"/);
  assert.match(body, /property="og:image"/);
  assert.match(body, /https:\/\/game-launchpad-pickett\.netlify\.app\/img\/og-image\.png/);
  assert.match(body, /name="twitter:card" content="summary_large_image"/);
  assert.match(body, /rel="icon" href="\/favicon\.svg"/);
  assert.match(body, /name="robots" content="noindex"/);
});

test("production without a cookie shows a login page that still has share tags", async () => {
  setEnv("secret-ok");
  const res = await gate(new Request("https://example.com/"), ctx("production"));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /name="password"/);
  assert.match(body, /property="og:title" content="Game Launchpad"/);
  assert.match(body, /og:image" content="https:\/\/game-launchpad-pickett\.netlify\.app\/img\/og-image\.png"/);
  assert.match(body, /name="robots" content="noindex"/);
});

test("a correct POST sets the HMAC cookie and redirects", async () => {
  setEnv("secret-ok");
  const res = await gate(
    new Request("https://example.com/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=" + encodeURIComponent("secret-ok")
    }),
    ctx("production")
  );
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("Location"), "/");
  const setCookie = res.headers.get("Set-Cookie");
  assert.match(setCookie, new RegExp("^" + COOKIE_NAME + "="));
  assert.equal(setCookie.includes("secret-ok"), false);
  const token = setCookie.split(";")[0].split("=")[1];
  assert.equal(await cookieMatches(token, "secret-ok"), true);
});

test("a wrong POST does not set a cookie", async () => {
  setEnv("secret-ok");
  const res = await gate(
    new Request("https://example.com/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=" + encodeURIComponent("nope")
    }),
    ctx("production")
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.match(await res.text(), /didn&#39;t work/);
});

test("a valid cookie bypasses the gate on production", async () => {
  setEnv("secret-ok");
  const token = await passwordToken("secret-ok");
  const res = await gate(new Request("https://example.com/games.json"), ctx("production", token));
  assert.equal(res, undefined);
});

test("edge function config covers all paths except the public assets", () => {
  assert.equal(config.path, "/*");
  assert.deepEqual(config.excludedPath, ["/img/og-image.png", "/favicon.svg"]);
  assert.equal(config.onError, "fail");
});
