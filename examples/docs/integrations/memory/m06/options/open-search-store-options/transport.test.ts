// A `fetch` carries every request of the built-in client; a `client` replaces it, and receives the
// distribution check first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./transport.ts";

test("fetch and client both carry the store's requests", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch" });
  t.after(() => server.close());
  const { seen } = await main(server.url);
  const tagged = server.requests.filter((request) => request.headers["x-opaque-id"] === "omega-memory");
  assert.equal(tagged[0]?.path, "/");
  assert.deepEqual(seen, [
    "GET /",
    "PUT /omega_memory_records",
    "PUT /omega_memory_vectors",
    "POST /omega_memory_records/_search"
  ]);
});
