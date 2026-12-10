// `upstash` builds the fetch client: every request goes to `url` with the token as a bearer token,
// through `fetch` when one is given. `client` replaces the fetch client entirely; a store with
// neither refuses to open, and so does an empty `url`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UpstashVectorMemoryStore } from "@omega/memory";
import { createFakeUpstashVectorIndex } from "../../../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";

test("upstash options, a custom fetch, and a custom client", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const { result, calls } = await withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), () =>
    main(INDEX_URL, "docs-example-token")
  );
  assert.ok(result.fetched >= 2);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${INDEX_URL}/`));
    assert.equal(call.headers.authorization, "Bearer docs-example-token");
  }
  assert.deepEqual(result.seen, ["GET /info", "POST /range/omega_memory_records"]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
  assert.equal(result.refused, "upstash-vector: pass either a client or upstash: { url, token }");
});

test("an empty url is refused when the client is built", async () => {
  await assert.rejects(
    UpstashVectorMemoryStore.open({ upstash: { url: "", token: "t" } }),
    /upstash-vector: a REST url is required/
  );
});
