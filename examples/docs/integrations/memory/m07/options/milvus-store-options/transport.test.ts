// `milvus` builds the fetch client: every request is a POST under `url`/v2/vectordb with the token
// as a bearer token, through `fetch` when one is given. `database` is accepted and sent nowhere.
// `client` replaces the fetch client entirely; it receives paths without the /v2/vectordb prefix.
// A non-zero `code` in an HTTP 200 answer throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MilvusMemoryStore } from "@omega/memory";
import { createMilvusStandIn } from "../../milvus-server.ts";
import { withServed } from "../../wire.ts";
import { http, liveSkip } from "../../live-server.ts";
import { main } from "./transport.ts";

const CLOUD = "https://in03-0123456789abcdef.serverless.gcp-us-west1.cloud.zilliz.com";

test("milvus options, a custom fetch, and a custom client", async () => {
  const milvus = createMilvusStandIn();
  const { result, calls } = await withServed(CLOUD, (m, p, b) => milvus.handle(m, p, b), () => main(CLOUD, "docs-example-token"));
  assert.ok(result.fetched >= 8);
  for (const call of calls.slice(0, result.fetched)) {
    assert.equal(call.method, "POST");
    assert.ok(call.url.startsWith(`${CLOUD}/v2/vectordb/`));
    assert.equal(call.headers.authorization, "Bearer docs-example-token");
    assert.ok(!JSON.stringify(call.body).includes("agents"), "the database name is sent nowhere");
  }
  assert.deepEqual(result.seen.slice(0, 3), ["/collections/list", "/collections/get_load_state", "/collections/list"]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
});

test("a non-zero code in an HTTP 200 answer throws", async () => {
  const { result } = await withServed(CLOUD, () => ({ code: 1800, message: "user hasn't authenticated" }), () =>
    MilvusMemoryStore.open({ milvus: { url: CLOUD } }).then(() => "opened", (error: Error) => error.message)
  );
  assert.equal(result, "milvus POST /collections/list -> code 1800: user hasn't authenticated");
});

// Live: Milvus standalone as the Milvus page shows, with authorization on in user.yaml
// (common.security.authorizationEnabled: true). The token of the built-in root user is
// `root:Milvus` until you change its password.
//   OMEGA_TEST_MILVUS_SECURED_URL=http://127.0.0.1:19530 OMEGA_TEST_MILVUS_SECURED_TOKEN=root:Milvus \
//     node scripts/docs/run-snippets.mjs --only milvus-store-options/transport
test(
  "live: a Milvus server with authorization on refuses a store without a token and accepts the example's",
  { skip: liveSkip("OMEGA_TEST_MILVUS_SECURED_URL", "Milvus with common.security.authorizationEnabled; a token in OMEGA_TEST_MILVUS_SECURED_TOKEN") },
  async (t) => {
    const url = process.env.OMEGA_TEST_MILVUS_SECURED_URL!.replace(/\/$/, "");
    const token = process.env.OMEGA_TEST_MILVUS_SECURED_TOKEN ?? "";
    const auth = { authorization: `Bearer ${token}` };
    const { status } = await http("POST", `${url}/v2/vectordb/collections/list`, {}, [401]);
    assert.equal(status, 401, `${url} answers without a token; turn authorization on`);
    const names = ["omega_memory_records", "omega_memory_vectors"];
    const has = async (collectionName: string) =>
      ((await http("POST", `${url}/v2/vectordb/collections/has`, { collectionName }, [], auth)).json as { data: { has: boolean } }).data.has;
    for (const name of names) assert.equal(await has(name), false, `${name} already exists on ${url}; use an empty server`);
    t.after(async () => {
      for (const name of names) await http("POST", `${url}/v2/vectordb/collections/drop`, { collectionName: name }, [], auth);
    });

    await assert.rejects(
      MilvusMemoryStore.open({ milvus: { url } }),
      /-> 401: .*user hasn't authenticated/,
      "no token: the first request is refused"
    );
    const result = await main(url, token);
    assert.ok(result.fetched >= 8);
    assert.deepEqual(result.seen.slice(0, 3), ["/collections/list", "/collections/get_load_state", "/collections/list"]);
    for (const name of names) assert.equal(await has(name), true, `${name} was created with the token`);
  }
);
