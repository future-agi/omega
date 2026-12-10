// Each graph name is its own graph key, sent as a command argument; `dropGraph()` deletes one key
// and leaves the other; dropping a graph that does not exist is not an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FalkorDbMemoryStore } from "@omega/memory";
import { startFalkorStandIn } from "../../stand-ins-falkor.ts";
import { main } from "./graph-name.ts";

test("graphName isolates tenants that share one server", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const { before, after } = await main(server.port);

  assert.deepEqual(before, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual(after, { acme: ["Acme's fiscal year starts in April."], globex: [] });
  assert.ok(server.commands.some((command) => command.join(" ") === "GRAPH.DELETE globex:memory"));
  const queries = server.commands.filter(([name]) => name === "GRAPH.QUERY");
  assert.ok(queries.every(([, key]) => key === "acme:memory" || key === "globex:memory"));
  assert.ok(queries.every(([, , query]) => !query!.includes("acme") && !query!.includes("globex")));
});

test("dropping a graph that no longer exists is not an error", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const store = await FalkorDbMemoryStore.open({ redis: { port: server.port }, graphName: "scratch" });
  await store.dropGraph();
  // The key is gone, so the server answers the second GRAPH.DELETE with an "empty key" error.
  await assert.doesNotReject(store.dropGraph());
  assert.equal(server.commands.filter((command) => command.join(" ") === "GRAPH.DELETE scratch").length, 2);
  await store.close();
});
