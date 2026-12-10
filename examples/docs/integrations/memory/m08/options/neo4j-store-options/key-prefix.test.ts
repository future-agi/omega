// Each prefix sees only its own nodes, `dropPrefix()` removes one tenant's nodes and leaves the
// other's, and the prefix travels as a bound parameter, never inside the Cypher text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { neo4jQueryApiFetch, withGlobalFetch } from "../../stand-ins-graph.ts";
import { main } from "./key-prefix.ts";

test("keyPrefix isolates tenants that share one database", async () => {
  const server = neo4jQueryApiFetch();
  const { before, after } = await withGlobalFetch(server.fetch, () => main());

  assert.deepEqual(before, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual(after, { acme: ["Acme's fiscal year starts in April."], globex: [] });

  const graph = server.databases.get("neo4j")!;
  assert.deepEqual(graph.records.map((node) => node.prefix), ["acme"]);
  assert.ok(graph.ran.every((entry) => !entry.statement.includes("acme") && !entry.statement.includes("globex")));
  assert.ok(graph.ran.some((entry) => entry.parameters.prefix === "globex"));
});
