// Each prefix sees only its own nodes, `dropPrefix()` removes one tenant's nodes and leaves the
// other's, and the prefix travels as a Bolt parameter, never inside the Cypher text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCypherGraphStandIn, startBoltStandIn } from "../../stand-ins-graph.ts";
import { main } from "./key-prefix.ts";

test("keyPrefix isolates tenants that share one server", async (t) => {
  const graph = createCypherGraphStandIn();
  const server = await startBoltStandIn(graph);
  t.after(() => server.close());
  const { before, after } = await main(server.port);

  assert.deepEqual(before, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual(after, { acme: ["Acme's fiscal year starts in April."], globex: [] });
  assert.deepEqual(graph.records.map((node) => node.prefix), ["acme"]);
  assert.ok(graph.ran.every((entry) => !entry.statement.includes("acme") && !entry.statement.includes("globex")));
});
