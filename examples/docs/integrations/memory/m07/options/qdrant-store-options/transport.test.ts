// `qdrant` builds the fetch client: every request goes to `url` with the `api-key` header, through
// `fetch` when one is given. `client` replaces the fetch client entirely. With neither, the store
// uses http://127.0.0.1:6333 and sends no key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { QdrantMemoryStore } from "@omega/memory";
import { createQdrantStandIn } from "../../qdrant-server.ts";
import { withServed } from "../../wire.ts";
import { http, liveSkip } from "../../live-server.ts";
import { main } from "./transport.ts";

const CLOUD = "https://omega-docs.eu-central.aws.cloud.qdrant.io:6333";

test("qdrant options, a custom fetch, and a custom client", async () => {
  const qdrant = createQdrantStandIn();
  const { result, calls } = await withServed(CLOUD, (m, p, b) => qdrant.handle(m, p, b), () => main(CLOUD, "docs-example-key"));
  assert.ok(result.fetched >= 3);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${CLOUD}/collections/`));
    assert.equal(call.headers["api-key"], "docs-example-key");
  }
  assert.deepEqual(result.seen, [
    "GET /collections/omega_memory_records/exists",
    "GET /collections/omega_memory_vectors/exists",
    "POST /collections/omega_memory_records/points/scroll"
  ]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
});

test("with no options the store talks to 127.0.0.1:6333 without a key", async () => {
  const qdrant = createQdrantStandIn();
  const { calls } = await withServed("http://127.0.0.1:6333", (m, p, b) => qdrant.handle(m, p, b), () => QdrantMemoryStore.open());
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.headers["api-key"] === undefined));
});

// Live: a Qdrant server that requires an API key, for example
//   docker run -d --name omega-qdrant-keyed -p 6334:6333 -e QDRANT__SERVICE__API_KEY=choose-a-key qdrant/qdrant:v1.15.1
//   OMEGA_TEST_QDRANT_SECURED_URL=http://127.0.0.1:6334 OMEGA_TEST_QDRANT_SECURED_KEY=choose-a-key \
//     node scripts/docs/run-snippets.mjs --only qdrant-store-options/transport
test(
  "live: a Qdrant server with an API key refuses a store without it and accepts the example's api-key header",
  { skip: liveSkip("OMEGA_TEST_QDRANT_SECURED_URL", "Qdrant started with QDRANT__SERVICE__API_KEY; the key in OMEGA_TEST_QDRANT_SECURED_KEY") },
  async (t) => {
    const url = process.env.OMEGA_TEST_QDRANT_SECURED_URL!.replace(/\/$/, "");
    const apiKey = process.env.OMEGA_TEST_QDRANT_SECURED_KEY ?? "";
    const auth = { "api-key": apiKey };
    const { status } = await http("GET", `${url}/collections`, undefined, [401]);
    assert.equal(status, 401, `${url} answers without a key; start it with QDRANT__SERVICE__API_KEY`);
    const names = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of names) {
      const exists = (await http("GET", `${url}/collections/${name}/exists`, undefined, [], auth)).json as { result: { exists: boolean } };
      assert.equal(exists.result.exists, false, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of names) await http("DELETE", `${url}/collections/${name}`, undefined, [404], auth);
    });

    await assert.rejects(QdrantMemoryStore.open({ qdrant: { url } }), /-> 401/, "no key: the first request is refused");
    const result = await main(url, apiKey);
    assert.ok(result.fetched >= 3);
    assert.deepEqual(result.seen, [
      "GET /collections/omega_memory_records/exists",
      "GET /collections/omega_memory_vectors/exists",
      "POST /collections/omega_memory_records/points/scroll"
    ]);
    for (const name of names) {
      const exists = (await http("GET", `${url}/collections/${name}/exists`, undefined, [], auth)).json as { result: { exists: boolean } };
      assert.equal(exists.result.exists, true, `${name} was created with the key`);
    }
  }
);
