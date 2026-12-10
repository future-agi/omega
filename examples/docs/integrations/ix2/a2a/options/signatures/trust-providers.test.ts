// Keys from an inline JWKS, a key server behind a header, a disallowed kid, the card's jku on a listed
// origin (fetched) and on an unlisted one (never fetched), and the rotation policy's key counts and
// renewal window.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./trust-providers.ts";
import { main as output } from "./trust-providers-output.ts";

test("trust providers and rotation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "inline JWKS              ok true; no issues",
    "key server, header       ok true; no issues",
    "key server, no header    ok false; key_missing, trust_provider_fetch_failed",
    "kid not allowed          ok false; key_missing, trust_provider_key_not_allowed",
    "jku, origin listed       ok true; no issues",
    "jku, origin not listed   ok false; key_missing, trust_provider_jku_not_allowed",
    "rotation: 2 active keys  ok false; active_key_count_low",
    "rotation: renew in 30d   ok false; key_expires_soon",
    "fetched through trustProviderFetch: /jwks.json, /jwks.json"
  ]);
  const jwksFetches = peer.requests.filter((request) => request.path === "/jwks.json");
  assert.equal(jwksFetches.length, 4, "key server twice through the recording fetch, then the kid check and the listed jku; the unlisted jku is never fetched");
  assert.equal(typeof main, "function");
});
