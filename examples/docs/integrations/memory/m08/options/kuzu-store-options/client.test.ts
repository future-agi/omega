// The injected client carries every call: two CREATE NODE TABLE statements and a paged sequence
// read at open, one MERGE per put, one paged record load per search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { kuzuStandIn } from "../../stand-ins-kuzu.ts";
import { main } from "./client.ts";

test("every call goes through the injected client", async () => {
  const server = kuzuStandIn();
  const counts = await withGlobalFetch(server.fetch, () => main());
  assert.deepEqual(counts, { CREATE: 2, MATCH: 2, MERGE: 1 });
  assert.equal(server.requests.length, 5);
});
