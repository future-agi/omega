// The verify functions' options: the synchronous function uses only local keys (trustedKeys,
// keyStore) and never fetches; the asynchronous one loads trust providers first; the resolver reports
// the key set alone; without `mode`, a report with a key set says enforce; and with
// no key, only requireSignature fails an unsigned card.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  verifyA2AAgentCardSignatures,
  verifyA2AAgentCardSignaturesWithTrustProviders
} from "@omega/core";
import { CARD, JWKS, KID, SECRET, signCard } from "./sign.ts";
import { main } from "./verify.ts";
import { main as output } from "./verify-output.ts";

test("verification options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const reports = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "sync, trustProviders:  ok false; key_missing",
    "async, trustProviders: ok true; verified fx-2026; mode enforce",
    "key set only:          ok true; 1 key for fx-2026",
    "unsigned:              ok true; no issues",
    "unsigned, required:    ok false; signature_required"
  ]);
  assert.equal(reports.offline.trustProvider, undefined, "the synchronous report has no key-set part");
  assert.equal(reports.online.trustProvider?.providerCount, 1);
});

test("the synchronous function never fetches; the asynchronous one does", async () => {
  const card = signCard(CARD);
  const fetched: string[] = [];
  const trustProviderFetch = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    return Response.json(JWKS);
  }) as typeof fetch;
  const options = {
    trustProviders: [{ id: "fx-keys", url: "https://keys.fx.example/jwks.json" }],
    trustProviderFetch,
    trustProviderHeaders: { "x-jwks-token": "keys-token" }
  };
  assert.equal(verifyA2AAgentCardSignatures(card, options).ok, false);
  assert.deepEqual(fetched, []);
  assert.equal((await verifyA2AAgentCardSignaturesWithTrustProviders(card, options)).ok, true);
  assert.deepEqual(fetched, ["https://keys.fx.example/jwks.json"]);
});

test("local keys work in both; allowedAlgorithms and now apply to both", async () => {
  const card = signCard(CARD);
  assert.equal(verifyA2AAgentCardSignatures(card, { trustedKeys: { [KID]: SECRET } }).ok, true);
  const wrongAlg = verifyA2AAgentCardSignatures(card, { trustedKeys: { [KID]: SECRET }, allowedAlgorithms: ["ES256"] });
  assert.deepEqual(wrongAlg.issues.map((issue) => issue.code), ["algorithm_not_allowed"]);
  const keyStore = [{ kid: KID, key: SECRET, expiresAt: "2026-09-30T00:00:00Z" }];
  assert.equal(verifyA2AAgentCardSignatures(card, { keyStore, now: "2026-09-25T00:00:00Z" }).ok, true);
  const expired = verifyA2AAgentCardSignatures(card, { keyStore, now: "2026-10-01T00:00:00Z" });
  assert.deepEqual(expired.issues.map((issue) => issue.code), ["key_expired"]);
  const rotation = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
    trustProviders: [{ id: "fx-keys", jwks: JWKS }],
    trustProviderRotationPolicy: { minActiveKeys: 2 }
  });
  assert.equal(rotation.ok, false, "a rotation policy the key set breaks fails a verified card");
  assert.equal(verifyA2AAgentCardSignatures(card, { trustProviderRotationPolicy: { minActiveKeys: 2 }, trustedKeys: { [KID]: SECRET } }).ok,
    true, "the synchronous function ignores the rotation policy");
  assert.equal((await main(card, CARD, JWKS)).online.ok, true);
});
