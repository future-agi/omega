// `weaviate` builds the fetch client: every request goes under `url`/v1 with the key as a bearer
// token, through `fetch` when one is given. `client` replaces the fetch client entirely; its paths
// are relative to /v1. With no options the store uses http://127.0.0.1:8080 and no credentials.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WeaviateMemoryStore } from "@omega/memory";
import { createWeaviateStandIn } from "../../weaviate-server.ts";
import { withServed } from "../../wire.ts";
import { http, liveSkip } from "../../live-server.ts";
import { main } from "./transport.ts";

const CLOUD = "https://omega-docs.c0.europe-west3.gcp.weaviate.cloud";

test("weaviate options, a custom fetch, and a custom client", async () => {
  const weaviate = createWeaviateStandIn();
  const { result, calls } = await withServed(CLOUD, (m, p, b) => weaviate.handle(m, p, b), () => main(CLOUD, "docs-example-key"));
  assert.ok(result.fetched >= 3);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${CLOUD}/v1/`));
    assert.equal(call.headers.authorization, "Bearer docs-example-key");
  }
  assert.deepEqual(result.seen, [
    "GET /schema/OmegaMemoryRecords",
    "GET /schema/OmegaMemoryVectors",
    "POST /graphql"
  ]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
});

test("with no options the store uses 127.0.0.1:8080 and sends no credentials", async () => {
  const weaviate = createWeaviateStandIn();
  const { calls } = await withServed("http://127.0.0.1:8080", (m, p, b) => weaviate.handle(m, p, b), () => WeaviateMemoryStore.open());
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.headers.authorization === undefined));
});

// Live: a Weaviate server with API-key authentication and anonymous access off, for example
//   docker run -d --name omega-weaviate-keyed -p 8081:8080 --tmpfs /var/lib/weaviate \
//     -e AUTHENTICATION_ANONYMOUS_ACCESS_ENABLED=false -e AUTHENTICATION_APIKEY_ENABLED=true \
//     -e AUTHENTICATION_APIKEY_ALLOWED_KEYS=choose-a-key -e AUTHENTICATION_APIKEY_USERS=omega \
//     -e PERSISTENCE_DATA_PATH=/var/lib/weaviate -e DEFAULT_VECTORIZER_MODULE=none \
//     -e CLUSTER_HOSTNAME=node1 -e RAFT_JOIN=node1 -e RAFT_BOOTSTRAP_EXPECT=1 semitechnologies/weaviate:1.27.1
//   OMEGA_TEST_WEAVIATE_SECURED_URL=http://127.0.0.1:8081 OMEGA_TEST_WEAVIATE_SECURED_KEY=choose-a-key \
//     node scripts/docs/run-snippets.mjs --only weaviate-store-options/transport
test(
  "live: a Weaviate server with API-key auth refuses a store without it and accepts the example's bearer key",
  { skip: liveSkip("OMEGA_TEST_WEAVIATE_SECURED_URL", "Weaviate with AUTHENTICATION_APIKEY_ENABLED; the key in OMEGA_TEST_WEAVIATE_SECURED_KEY") },
  async (t) => {
    const url = process.env.OMEGA_TEST_WEAVIATE_SECURED_URL!.replace(/\/$/, "");
    const apiKey = process.env.OMEGA_TEST_WEAVIATE_SECURED_KEY ?? "";
    const auth = { authorization: `Bearer ${apiKey}` };
    const { status } = await http("GET", `${url}/v1/schema`, undefined, [401]);
    assert.equal(status, 401, `${url} answers without a key; turn anonymous access off`);
    const classes = ["OmegaMemoryRecords", "OmegaMemoryVectors"];
    for (const name of classes) {
      const { status: found } = await http("GET", `${url}/v1/schema/${name}`, undefined, [404], auth);
      assert.equal(found, 404, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of classes) await http("DELETE", `${url}/v1/schema/${name}`, undefined, [400, 404], auth);
    });

    await assert.rejects(WeaviateMemoryStore.open({ weaviate: { url } }), /401/, "no key: the first request is refused");
    const result = await main(url, apiKey);
    assert.ok(result.fetched >= 3);
    assert.deepEqual(result.seen, ["GET /schema/OmegaMemoryRecords", "GET /schema/OmegaMemoryVectors", "POST /graphql"]);
    for (const name of classes) {
      const { status: created } = await http("GET", `${url}/v1/schema/${name}`, undefined, [], auth);
      assert.equal(created, 200, `${name} was created with the key`);
    }
  }
);
