// With an embedder, indexVectors() writes one vector per record into a hash named after the
// embedder, and registers the embedder in the spaces set so delete can clean every space. The
// semantic question finds the invoice rule; the graph leg reaches the schedule record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RedisMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startRedisStandIn } from "../../redis-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("vectors live in <prefix>:vectors:<embedder id>, and delete removes them", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const { indexed, semantic, multiHop, deleted } = await main(conceptEmbedder, { port: server.port });

  assert.equal(indexed, 3);
  assert.equal(semantic[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(multiHop[1]?.reason ?? "", /1 hop away/);

  const keys = server.databases.get(0)!;
  assert.deepEqual([...(keys.get("omega_memory:spaces") as Set<string>)], ["concept-v1"]);
  const vectors = keys.get("omega_memory:vectors:concept-v1") as Map<string, string>;
  assert.equal(vectors.size, 2, "the deleted record's vector is gone");
  assert.equal(vectors.has(deleted), false);
  assert.deepEqual(JSON.parse([...vectors.values()][0]!), [0, 0, 0]);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await RedisMemoryStore.open({
    redis: { port: server.port },
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  await store.close();
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
