// gate v2.1 (launcher v1.3)
// Public key-version endpoint. Games call it on page opens to learn whether everyone was signed out.
// It's only a number. Netlify's CDN caches it for 5 minutes, so most checks never run this function.
// To sign everyone out, raise the number in Blobs (store "gate", key "key-version"); see README.
import { getStore } from "@netlify/blobs";
import { readKeyVersion, storeName } from "../lib/launcher.js";

export const config = {
  path: "/gate/version",
  cache: "manual",
  onError: "fail"
};

export default async (request, context) => {
  try {
    const store = getStore({ name: storeName(context), consistency: "strong" });
    const v = await readKeyVersion(store);
    return new Response(JSON.stringify({ v }), {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=0, must-revalidate",
        "netlify-cdn-cache-control": "public, s-maxage=300"
      }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: "unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store", "netlify-cdn-cache-control": "no-store" }
    });
  }
};
