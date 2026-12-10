// The example runs as written, through the store's own Query API client, against an in-process
// stand-in for the server (CI starts no Neo4j). The records land as nodes holding their exact JSON,
// and the graph leg reaches the launch record through "Project Atlas".
import assert from "node:assert/strict";
import { test } from "node:test";
import { Neo4jMemoryStore } from "@omega/memory";
import { main } from "./neo4j.ts";
import { createCypherGraphStandIn, neo4jQueryApiFetch, withGlobalFetch } from "./stand-ins-graph.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example stores nodes and the graph leg reaches the second record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = neo4jQueryApiFetch();
  const hits = await withGlobalFetch(server.fetch, () => main());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/neo4j.md", "examples/docs/integrations/memory/m08/neo4j.ts"), "prints what the page shows");

  assert.deepEqual(
    hits.map((hit) => hit.record.content),
    ["Priya Raman leads Project Atlas.", "Project Atlas ships to customers in October."]
  );
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "9.50 Priya Raman leads Project Atlas.",
    "2.80 Project Atlas ships to customers in October."
  ]);

  assert.ok(server.requests.every((request) => request.url === "http://127.0.0.1:7474/db/neo4j/query/v2"));
  assert.equal(server.requests[0]!.statement.startsWith("CREATE INDEX omega_record_id IF NOT EXISTS"), true);
  const graph = server.databases.get("neo4j")!;
  assert.equal(graph.records.length, 3);
  for (const node of graph.records) {
    assert.equal(node.prefix, "omega_memory");
    assert.equal(node.rec, JSON.stringify(JSON.parse(node.rec)), "the record is one exact JSON string");
  }
});

test("without graph: true the second record is not found", async () => {
  const graph = createCypherGraphStandIn();
  const store = await Neo4jMemoryStore.open({ client: graph });
  for (const content of ["Priya Raman leads Project Atlas.", "Project Atlas ships to customers in October."]) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({ text: "What is Priya Raman working on?", scopes: ["global"] });
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Priya Raman leads Project Atlas."]);
});
