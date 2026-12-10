// `turbopuffer` builds the fetch client: every request goes to `baseUrl` with the key as a bearer
// token, through `fetch` when one is given. `client` replaces the fetch client entirely, and a store
// with neither refuses to open. A 2xx answer carrying the documented error envelope still throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TurbopufferMemoryStore } from "@omega/memory";
import { createFakeTurbopufferTransport } from "../../../../../../../packages/memory/src/backends/memory-turbopuffer-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

const BASE = "https://gcp-us-central1.turbopuffer.com";

test("turbopuffer options, a custom fetch, and a custom client", async () => {
  const fake = createFakeTurbopufferTransport();
  const { result, calls } = await withServed(BASE, (method, path, body) => fake.request(method, path, body), () =>
    main(BASE, "docs-example-key")
  );
  assert.ok(result.fetched >= 2);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${BASE}/`));
    assert.equal(call.headers.authorization, "Bearer docs-example-key");
  }
  assert.deepEqual(result.seen, ["GET /v1/namespaces", "POST /v2/namespaces/omega_memory_records/query"]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored base URL was never contacted");
  assert.match(result.refused, /supply either `client` \(a transport\) or `turbopuffer`/);
});

test("an error envelope on a 2xx answer throws", async () => {
  const { result } = await withServed(BASE, () => ({ status: "error", error: "namespace is locked" }), () =>
    TurbopufferMemoryStore.open({ turbopuffer: { baseUrl: BASE, apiKey: "k" } }).then(
      () => "opened",
      (error: Error) => error.message
    )
  );
  assert.equal(result, "turbopuffer GET /v1/namespaces -> error: namespace is locked");
});
