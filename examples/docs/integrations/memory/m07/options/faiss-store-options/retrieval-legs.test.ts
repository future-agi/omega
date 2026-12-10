// With an embedder, `indexVectors()` writes one exact vector per record and embedder into the
// sidecar, and every search builds an index over the admitted vectors and asks it for all of them.
// The semantic question finds the invoice rule, and the graph leg reaches the schedule record.
// Vectors of different embedders sit side by side, and `delete` removes both. `embeddingWeight`
// scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FaissMemoryStore, type MemoryEmbedder } from "@omega/memory";
import { searches } from "../../faiss-stand-in.ts";
import { standInPackage } from "../../optional-packages.ts";
import { conceptEmbedder } from "../../wire.ts";
import { installedPackageUrl, liveSkip, runModuleSource } from "../../live-server.ts";
import { main } from "./retrieval-legs.ts";

standInPackage("faiss-napi", new URL("../../faiss-stand-in.ts", import.meta.url).href);

function tempFile(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-faiss-legs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "omega-faiss.json");
}

test("vectors live in the sidecar, and the legs rank what the page says", async (t) => {
  const file = tempFile(t);
  const result = await main(conceptEmbedder, file);
  assert.equal(result.indexed, 3);
  const sidecar = JSON.parse(readFileSync(file, "utf8")) as { vectors: { space: string; exact: string }[] };
  assert.equal(sidecar.vectors.length, 3);
  assert.ok(sidecar.vectors.every((row) => row.space === "concept-v1" && typeof row.exact === "string"));
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
  assert.ok(searches.length >= 2 && searches.every((search) => search.k === search.total && search.dimension === 4));
});

test("each embedder keeps its own vectors, and delete removes them all", async (t) => {
  const file = tempFile(t);
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1, 0] };
  const first = await FaissMemoryStore.open(file, { embedder: conceptEmbedder });
  const record = await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  assert.deepEqual(await first.search({ text: "who must sign the big bills", scopes: ["global"] }), []);
  assert.deepEqual([await first.indexVectors(), await first.indexVectors()], [1, 0]);
  const second = await FaissMemoryStore.open(file, { embedder: other });
  assert.equal(await second.indexVectors(), 1);
  assert.equal(await first.indexVectors(), 0, "the first embedder's vector is still there");
  assert.equal(await second.delete(record.id), true);
  assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as { vectors: unknown[] }).vectors, []);
});

test("embeddingWeight scales the semantic term; 0 removes it", async (t) => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await FaissMemoryStore.open(tempFile(t), { embedder: conceptEmbedder, embeddingWeight: weight });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  let consulted = 0;
  let selected = 0;
  const store = await FaissMemoryStore.open(tempFile(t), {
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

// Live: npm install faiss-napi@0.10.3 in a directory outside the repository, then
//   OMEGA_TEST_OPTDEP_MODULES=<that directory> node scripts/docs/run-snippets.mjs --only faiss-store-options/retrieval-legs
// This file serves the stand-in in its own process, so the example runs again in a child process
// that loads the real package instead.
test(
  "live: with the real faiss-napi, the example builds real indexes and ranks what the page says",
  { skip: liveSkip("OMEGA_TEST_OPTDEP_MODULES", "a directory where faiss-napi is installed") },
  async (t) => {
    const installed = installedPackageUrl("faiss-napi");
    assert.ok(installed, "faiss-napi is installed under OMEGA_TEST_OPTDEP_MODULES");
    const file = tempFile(t);
    const source = `
      import { standInPackage } from ${JSON.stringify(new URL("../../optional-packages.ts", import.meta.url).href)};
      standInPackage("faiss-napi", ${JSON.stringify(installed)});
      const { main } = await import(${JSON.stringify(new URL("./retrieval-legs.ts", import.meta.url).href)});
      const { conceptEmbedder } = await import(${JSON.stringify(new URL("../../wire.ts", import.meta.url).href)});
      const faiss = await import("faiss-napi");
      const result = await main(conceptEmbedder, ${JSON.stringify(file)});
      const brief = (hits) => hits.map((hit) => [hit.score.toFixed(2), hit.record.content, hit.reason]);
      console.log(JSON.stringify({ exports: Object.keys(faiss.default ?? faiss).sort(), indexed: result.indexed,
        semantic: brief(result.semantic), multiHop: brief(result.multiHop) }));`;
    const run = await runModuleSource(source, { OMEGA_TEST_OPTDEP_MODULES: process.env.OMEGA_TEST_OPTDEP_MODULES! });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout) as {
      exports: string[];
      indexed: number;
      semantic: [string, string, string][];
      multiHop: [string, string, string][];
    };
    assert.ok(result.exports.includes("IndexHNSW") && !result.exports.includes("searches"), "the real package was loaded, not the stand-in");
    assert.equal(result.indexed, 3);
    const sidecar = JSON.parse(readFileSync(file, "utf8")) as { vectors: { space: string }[] };
    assert.deepEqual(sidecar.vectors.map((row) => row.space), ["concept-v1", "concept-v1", "concept-v1"]);
    assert.deepEqual(result.semantic[0]!.slice(0, 2), ["121.10", "Invoices above 50,000 USD need a second signature."]);
    assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit[1]), [
      "Marisol owns the quarterly ledger reconciliation.",
      "The quarterly ledger reconciliation moved to the second week of March."
    ]);
    assert.match(result.multiHop[1]![2], /1 hop away/);
  }
);
