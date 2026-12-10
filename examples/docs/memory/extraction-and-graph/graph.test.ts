import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryGraphIndex } from "@omega/memory";
import { main } from "./graph.ts";

test("expansion reaches two hops out, and a hidden memory is not a bridge", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { expansion, hidden } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "m1: hops 0, score 1, via ent:proper:vega cluster",
    "m2: hops 1, score 0.5, via ent:noun_phrase:nightly etl job",
    "m3: hops 2, score 0.2125, via ent:noun_phrase:pricing model",
    "without m2: m1",
    '{"protocol":"omega-memory-graph/v0","extractorId":"omega-deterministic-graph-extractor/v0",' +
      '"eventCount":3,"entityCount":7,"relationCount":2}'
  ]);
  assert.deepEqual(expansion.seedEntityIds, ["ent:proper:vega cluster"]);
  assert.deepEqual(hidden.withheldEntityIds, []);
});

test("ingest is idempotent by id; entity and relationsOf read the projection", async () => {
  const index = createMemoryGraphIndex();
  await index.ingest([{ id: "a", text: "Vega Cluster runs the nightly ETL job." }]);
  await index.ingest([{ id: "a", text: "Something else entirely about Zeta Corp." }]);
  assert.equal(index.summary().eventCount, 1);
  assert.equal(index.has("a"), true);
  assert.deepEqual(index.entity("ent:proper:vega cluster")?.sourceEventIds, ["a"]);
  assert.deepEqual(
    index.relationsOf("ent:proper:vega cluster").map((relation) => relation.predicate),
    ["uses", "uses"]
  );
  await assert.rejects(index.ingest([{ id: "", text: "x" }]), { code: "MEMGRAPH_INVALID_EVENT" });
});
