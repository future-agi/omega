// A `fetch` carries every request of the built-in client (here it adds a header); a `client`
// replaces the built-in client entirely, and `elastic` is then ignored.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./transport.ts";

test("fetch and client both carry the store's requests", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  const { seen } = await main(server.url);
  const tagged = server.requests.filter((request) => request.headers["x-opaque-id"] === "omega-memory");
  assert.deepEqual(tagged.map((request) => `${request.method} ${request.path}`), [
    "PUT /omega_memory_records",
    "PUT /omega_memory_vectors",
    "POST /omega_memory_records/_search"
  ]);
  assert.deepEqual(seen, [
    "PUT /omega_memory_records",
    "PUT /omega_memory_vectors",
    "POST /omega_memory_records/_search",
    "POST /omega_memory_records/_bulk?refresh=true"
  ]);
});
