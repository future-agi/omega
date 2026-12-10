// The example runs as written, through the store's own Bolt client, against a loopback server that
// speaks Bolt 4.4 over an in-process stand-in graph (CI starts no Memgraph). The store sends
// Memgraph's own index statements, the records land as nodes holding their exact JSON, and the
// graph leg reaches the launch record through "Project Atlas".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memgraph.ts";
import { createCypherGraphStandIn, startBoltStandIn } from "./stand-ins-graph.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example stores nodes over Bolt and the graph leg reaches the second record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const graph = createCypherGraphStandIn();
  const server = await startBoltStandIn(graph);
  t.after(() => server.close());
  const hits = await main({ memgraph: { host: "127.0.0.1", port: server.port } });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/memgraph.md", "examples/docs/integrations/memory/m08/memgraph.ts"), "prints what the page shows");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "9.50 Priya Raman leads Project Atlas.",
    "2.80 Project Atlas ships to customers in October."
  ]);
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.deepEqual(graph.ran.slice(0, 2).map((entry) => entry.statement), [
    "CREATE INDEX ON :OmegaRecord(rid)",
    "CREATE INDEX ON :OmegaVector(space)"
  ]);
  assert.equal(graph.records.length, 3);
  for (const node of graph.records) {
    assert.equal(node.prefix, "omega_memory");
    assert.equal(node.rec, JSON.stringify(JSON.parse(node.rec)), "the record is one exact JSON string");
  }
  assert.deepEqual(server.hellos, [{ user_agent: "omega-memory/1.0", scheme: "none" }]);
});
