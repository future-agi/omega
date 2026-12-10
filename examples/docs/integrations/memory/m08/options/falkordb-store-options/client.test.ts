// The injected client carries every command: the RESULTSET_SIZE read, the index statement and the
// sequence read at open, one GRAPH.QUERY per put and one per search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startFalkorStandIn } from "../../stand-ins-falkor.ts";
import { main } from "./client.ts";

test("every command goes through the injected client", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const counts = await main(server.port);
  assert.deepEqual(counts, { "GRAPH.CONFIG": 1, "GRAPH.QUERY": 4 });
  assert.equal(server.commands.length, 5);
});
