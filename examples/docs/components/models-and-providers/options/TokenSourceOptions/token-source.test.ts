// scope is the claim the signed JWT asks for, fetch sends the token exchange, now is the clock, and a
// cached token is replaced skewSeconds before it expires.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createServiceAccountTokenSource, type ServiceAccount } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, vendorReply } from "@omega/core/testing";
import { throwawayKeyFile, VERTEX_URL } from "../../vertex-key.ts";
import { main } from "./token-source.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** A stand-in for Google's token endpoint that records each exchange's scope claim. */
function tokenEndpoint(scopes: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), TOKEN_URL);
    const assertion = new URLSearchParams(String(init?.body)).get("assertion") ?? "";
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1]!, "base64url").toString("utf8")) as { scope: string };
    scopes.push(claims.scope);
    return new Response(JSON.stringify({ access_token: `token-${scopes.length}`, expires_in: 3600 }));
  }) as typeof fetch;
}

function serviceAccount(t: { after: (fn: () => void) => void }): ServiceAccount {
  const key = throwawayKeyFile();
  t.after(key.cleanup);
  return JSON.parse(readFileSync(key.file, "utf8")) as ServiceAccount;
}

test("the exchange goes through fetch with the scope, and skewSeconds: 300 refreshes 3,301 s later", async (t) => {
  let time = Date.parse("2026-09-25T09:00:00Z");
  const exchanges = [1, 2].map(() => ({ request: { url: VERTEX_URL }, response: vendorReply(MODELS.google, { text: "Lisbon." }) }));
  const replay = installReplayFetch({ exchanges });
  const replayFetch = globalThis.fetch;
  const bearer: string[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    bearer.push(new Headers(init?.headers).get("authorization") ?? "(none)");
    const response = await replayFetch(input, init);
    time += 3_301_000; // 55 minutes and 1 second pass between the two model calls
    return response;
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = replayFetch; replay.restore(); });

  const scopes: string[] = [];
  const results = await main(serviceAccount(t), tokenEndpoint(scopes), () => time);
  replay.assertDone();
  assert.deepEqual(results.map((result) => result.content), ["Lisbon.", "Lisbon."]);
  const scope = "https://www.googleapis.com/auth/cloud-platform";
  assert.deepEqual(scopes, [scope, scope], "the token endpoint was called through fetch, once per minted token");
  assert.deepEqual(bearer, ["Bearer token-1", "Bearer token-2"], "299 s before expiry is inside the 300-s margin");
});

test("the defaults: a 60-s margin reuses the token 3,301 s later, and the cloud-platform scope", async (t) => {
  let time = Date.parse("2026-09-25T09:00:00Z");
  const scopes: string[] = [];
  const source = createServiceAccountTokenSource(serviceAccount(t), { fetch: tokenEndpoint(scopes), now: () => time });
  assert.equal(await source(), "token-1");
  time += 3_301_000;
  assert.equal(await source(), "token-1");
  time += 240_000; // 3,541 s: inside the default 60-s margin
  assert.equal(await source(), "token-2");
  assert.deepEqual(scopes, ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/cloud-platform"]);

  const narrow: string[] = [];
  const readOnly = createServiceAccountTokenSource(serviceAccount(t), {
    fetch: tokenEndpoint(narrow),
    scope: "https://www.googleapis.com/auth/cloud-platform.read-only"
  });
  await readOnly();
  assert.deepEqual(narrow, ["https://www.googleapis.com/auth/cloud-platform.read-only"]);
});

test("a failed exchange rejects with the endpoint's status", async (t) => {
  const source = createServiceAccountTokenSource(serviceAccount(t), {
    fetch: (async () => new Response("invalid_grant", { status: 400 })) as typeof fetch
  });
  await assert.rejects(source(), {
    message: "vertex token exchange failed: 400 invalid_grant Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one."
  });
});
