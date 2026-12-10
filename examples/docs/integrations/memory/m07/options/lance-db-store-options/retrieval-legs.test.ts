// With an embedder, `indexVectors()` writes one row per record and embedder into
// `omega_memory_vectors`, and the semantic question finds the invoice rule. A second embedder's
// rows sit beside the first one's, and `delete` removes both. The graph leg reaches the schedule
// record. `embeddingWeight` scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LanceDbMemoryStore, lanceDbVectorKey, type MemoryEmbedder } from "@omega/memory";
import { databases } from "../../lancedb-stand-in.ts";
import { standInPackage } from "../../optional-packages.ts";
import { conceptEmbedder } from "../../wire.ts";
import { installedPackageUrl, liveSkip, runModuleSource } from "../../live-server.ts";
import { main } from "./retrieval-legs.ts";

standInPackage("@lancedb/lancedb", new URL("../../lancedb-stand-in.ts", import.meta.url).href);

test("vectors live in a Lance table, and the legs rank what the page says", async () => {
  const result = await main(conceptEmbedder, "memory://docs-legs");
  assert.equal(result.indexed, 3);
  const rows = databases.get("memory://docs-legs")!.get("omega_memory_vectors")!;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.key, lanceDbVectorKey("concept-v1", String(row.id)));
    assert.equal(row.space, "concept-v1");
    assert.equal(typeof row.exact, "string", "the exact vector rides as JSON text");
  }
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("each embedder keeps its own vectors, and delete removes them all", async () => {
  const uri = "memory://docs-spaces";
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1, 0] };
  const first = await LanceDbMemoryStore.open(uri, { embedder: conceptEmbedder });
  const record = await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  assert.deepEqual(await first.search({ text: "who must sign the big bills", scopes: ["global"] }), []);
  assert.deepEqual([await first.indexVectors(), await first.indexVectors()], [1, 0]);
  const second = await LanceDbMemoryStore.open(uri, { embedder: other });
  assert.equal(await second.indexVectors(), 1);
  assert.equal(await first.indexVectors(), 0, "the first embedder's vector is still there");
  assert.equal(databases.get(uri)!.get("omega_memory_vectors")!.length, 2);
  assert.equal(await second.delete(record.id), true);
  assert.equal(databases.get(uri)!.get("omega_memory_vectors")!.length, 0);
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await LanceDbMemoryStore.open(`memory://docs-weight-${weight}`, { embedder: conceptEmbedder, embeddingWeight: weight });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await LanceDbMemoryStore.open("memory://docs-ignored", {
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});

// Live: npm install @lancedb/lancedb@0.37.1 in a directory outside the repository, then
//   OMEGA_TEST_OPTDEP_MODULES=<that directory> node scripts/docs/run-snippets.mjs --only lance-db-store-options/retrieval-legs
// This file serves the stand-in in its own process, so the example runs again in a child process
// that loads the real package instead, with its tables in a temporary directory.
test(
  "live: with the real @lancedb/lancedb, the example writes real Lance tables and ranks what the page says",
  { skip: liveSkip("OMEGA_TEST_OPTDEP_MODULES", "a directory where @lancedb/lancedb is installed") },
  async (t) => {
    const installed = installedPackageUrl("@lancedb/lancedb");
    assert.ok(installed, "@lancedb/lancedb is installed under OMEGA_TEST_OPTDEP_MODULES");
    const dir = mkdtempSync(join(tmpdir(), "omega-docs-lance-legs-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = `
      import { standInPackage } from ${JSON.stringify(new URL("../../optional-packages.ts", import.meta.url).href)};
      standInPackage("@lancedb/lancedb", ${JSON.stringify(installed)});
      const { main } = await import(${JSON.stringify(new URL("./retrieval-legs.ts", import.meta.url).href)});
      const { conceptEmbedder } = await import(${JSON.stringify(new URL("../../wire.ts", import.meta.url).href)});
      const lancedb = await import("@lancedb/lancedb");
      const result = await main(conceptEmbedder, ${JSON.stringify(dir)});
      const db = await lancedb.connect(${JSON.stringify(dir)});
      const vectors = await (await db.openTable("omega_memory_vectors")).countRows();
      const brief = (hits) => hits.map((hit) => [hit.score.toFixed(2), hit.record.content, hit.reason]);
      console.log(JSON.stringify({ exports: Object.keys(lancedb).sort(), tables: (await db.tableNames()).sort(), vectors,
        indexed: result.indexed, semantic: brief(result.semantic), multiHop: brief(result.multiHop) }));`;
    const run = await runModuleSource(source, { OMEGA_TEST_OPTDEP_MODULES: process.env.OMEGA_TEST_OPTDEP_MODULES! });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout) as {
      exports: string[];
      tables: string[];
      vectors: number;
      indexed: number;
      semantic: [string, string, string][];
      multiHop: [string, string, string][];
    };
    assert.ok(result.exports.includes("Table") && !result.exports.includes("databases"), "the real package was loaded, not the stand-in");
    assert.deepEqual(result.tables, ["omega_memory_records", "omega_memory_vectors"]);
    assert.equal(result.indexed, 3);
    assert.equal(result.vectors, 3, "one vector row per record");
    assert.deepEqual(result.semantic[0]!.slice(0, 2), ["121.10", "Invoices above 50,000 USD need a second signature."]);
    assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit[1]), [
      "Marisol owns the quarterly ledger reconciliation.",
      "The quarterly ledger reconciliation moved to the second week of March."
    ]);
    assert.match(result.multiHop[1]![2], /1 hop away/);
  }
);
