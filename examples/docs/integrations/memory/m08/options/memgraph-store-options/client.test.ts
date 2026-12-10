// The injected client carries every statement: two index statements and a sequence read at open,
// one MERGE per put, one record load per search; and the store's close() closes it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCypherGraphStandIn, startBoltStandIn } from "../../stand-ins-graph.ts";
import { main } from "./client.ts";

test("every statement goes through the injected client", async (t) => {
  const graph = createCypherGraphStandIn();
  const server = await startBoltStandIn(graph);
  t.after(() => server.close());
  const counts = await main(server.port);
  assert.deepEqual(counts, { CREATE: 2, MATCH: 2, MERGE: 1 });
  assert.equal(graph.ran.length, 5);
  assert.equal(server.hellos.length, 1, "one connection, opened by the injected client");
  // main() has returned, so store.close() has run: it closed the injected client, which closed the
  // one connection the server saw. whenIdle() rejects if that connection is still open.
  await server.whenIdle(1_000);
});
