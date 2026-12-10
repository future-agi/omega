// The example runs as written, through the store's own RESP client, against a loopback server that
// answers the store's GRAPH.QUERY statements over an in-process stand-in graph (CI starts no
// FalkorDB). Every value crosses the wire as base64url inside the query, the records land in the
// graph key `omega_memory`, and the graph leg reaches the launch record through "Project Atlas".
import assert from "node:assert/strict";
import { test } from "node:test";
import { FalkorDbMemoryStore } from "@omega/memory";
import { main } from "./falkordb.ts";
import { startFalkorStandIn } from "./stand-ins-falkor.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example stores a graph and the graph leg reaches the second record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const hits = await main({ redis: { host: "127.0.0.1", port: server.port } });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/falkordb.md", "examples/docs/integrations/memory/m08/falkordb.ts"), "prints what the page shows");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "9.50 Priya Raman leads Project Atlas.",
    "2.80 Project Atlas ships to customers in October."
  ]);
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.deepEqual(server.commands[0], ["GRAPH.CONFIG", "GET", "RESULTSET_SIZE"]);
  const graph = server.graphs.get(0)!.get("omega_memory")!;
  assert.equal(graph.records.length, 3);
  for (const node of graph.records) {
    const json = Buffer.from(node.rec, "base64url").toString("utf8");
    assert.equal(json, JSON.stringify(JSON.parse(json)), "the record is one exact JSON string, base64url on the wire");
  }
  const writes = server.commands.filter(([name, , query]) => name === "GRAPH.QUERY" && query!.includes("MERGE (r:Record"));
  assert.ok(writes.every(([, , query]) => !query!.includes("Priya")), "no record text appears raw in a query");
});

test("a load that reaches RESULTSET_SIZE throws instead of returning a short corpus", async (t) => {
  const server = await startFalkorStandIn({ resultSetSize: 2 });
  t.after(() => server.close());
  const store = await FalkorDbMemoryStore.open({ redis: { port: server.port } });
  for (const content of ["One.", "Two."]) await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  await assert.rejects(store.list(), /server's RESULTSET_SIZE \(2\) — the result may be TRUNCATED/);
  await store.close();
});
