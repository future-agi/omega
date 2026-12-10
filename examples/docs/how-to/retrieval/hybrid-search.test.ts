// Hybrid search with no key and no network: a deterministic concept embedder stands in for a real
// embedding model, and a fixed relevance table stands in for a cross-encoder reranker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createEnsembleRetriever, type RetrieverDocument } from "@omega/core";
import {
  corpus, createRetrievers, fuse, main, rerank, type HybridEmbedder, type RerankScore,
} from "./hybrid-search.js";

/** Words the stand-in embedder understands, each mapped to five concept axes. */
const CONCEPTS: Record<string, number[]> = {
  money: [1, 0.2, 0, 0, 0], back: [0.5, 0, 0, 0, 0], refunds: [1, 0.3, 0, 0, 0], return: [1, 0, 0, 0, 0],
  cancel: [0, 1, 0, 0, 0], subscription: [0, 1, 0, 0, 0], billing: [0, 1, 0, 0, 0],
  card: [0, 0, 1, 0, 0], declined: [0, 0, 1, 0, 0], charge: [0, 0, 1, 0, 0], issuer: [0, 0, 1, 0, 0],
  reset: [0, 0, 0, 1, 0], password: [0, 0, 0, 1, 0], settings: [0, 0, 0, 1, 0], security: [0, 0, 0, 1, 0],
  orders: [0, 0, 0, 0, 1], ship: [0, 0, 0, 0, 1],
};

/** A deterministic embedder: the sum of each known word's concept vector. Codes such as E1047 are unknown. */
function conceptEmbedder(): HybridEmbedder & { calls: string[][] } {
  const calls: string[][] = [];
  const embed = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .reduce((sum, word) => sum.map((value, axis) => value + (CONCEPTS[word]?.[axis] ?? 0)), [0, 0, 0, 0, 0]);
  return {
    calls,
    dimensions: 5,
    async embedBatch(texts) {
      calls.push([...texts]);
      return texts.map(embed);
    },
  };
}

/** A fixed relevance table standing in for a cross-encoder: the refund page answers the question. */
const RELEVANCE: Record<string, number> = { refunds: 0.92, e1047: 0.81, password: 0.05, cancel: 0.12 };
const crossEncoder: RerankScore = async (_query, docs) => docs.map((doc) => RELEVANCE[doc.id ?? ""] ?? 0);

const ids = (docs: RetrieverDocument[]) => docs.map((doc) => doc.id);
const query = "Can I get my money back after error E1047?";

async function example() {
  const results = await main(conceptEmbedder());
  const reranked = await rerank(results.hybridRetriever, crossEncoder).invoke(query);
  console.log(`reranked: ${ids(reranked).join(", ")}`);
  return { ...results, reranked };
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "keyword: e1047, password",
  "vector: refunds, cancel",
  "hybrid: e1047, refunds, password, cancel",
  "reranked: refunds, e1047",
];

test("a keyword-only match and a meaning-only match both surface in the fused list", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { keyword, vector, hybrid, reranked } = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  // BM25 finds the error code; the embedder has no vector for it.
  assert.equal(keyword[0]!.id, "e1047");
  assert.ok(!ids(vector).includes("e1047"));
  // The embedder finds the refund page, which shares no word with the query.
  assert.equal(vector[0]!.id, "refunds");
  assert.ok(!ids(keyword).includes("refunds"));
  assert.deepEqual(ids(hybrid).slice(0, 2), ["e1047", "refunds"]);
  // The reranker keeps topN and records each score on the document.
  assert.deepEqual(reranked.map((doc) => doc.metadata.relevanceScore), [0.92, 0.81]);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/hybrid-search.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the vector store embeds the corpus once, then one query per search", async () => {
  const embedder = conceptEmbedder();
  const { vector } = await createRetrievers(embedder);
  await vector.invoke(query);
  assert.deepEqual(embedder.calls, [corpus.map((doc) => doc.pageContent), [query]]);
});

test("fused scores follow sum(weight / (c + rank))", async () => {
  const { keyword, vector } = await createRetrievers(conceptEmbedder());
  // Equal weights tie the two first hits at 0.5/61; the first retriever's hit is seen first.
  assert.deepEqual(ids(await fuse(keyword, vector).invoke(query)), ["e1047", "refunds", "password", "cancel"]);
  // A weight ratio above (c + 2) / (c + 1) lifts the favoured list's second hit over the other's first.
  assert.ok(0.8 / 62 > 0.2 / 61 && (60 + 2) / (60 + 1) < 0.8 / 0.2);
  const keywordHeavy = await fuse(keyword, vector, [0.8, 0.2]).invoke(query);
  assert.deepEqual(ids(keywordHeavy), ["e1047", "password", "refunds", "cancel"]);
  const vectorHeavy = await fuse(keyword, vector, [0.2, 0.8]).invoke(query);
  assert.deepEqual(ids(vectorHeavy), ["refunds", "cancel", "e1047", "password"]);
});

test("a document both retrievers return appears once, scored from both ranks", async () => {
  const { keyword, vector } = await createRetrievers(conceptEmbedder());
  const both = "refunds for a declined card";
  assert.ok(ids(await keyword.invoke(both)).includes("refunds"));
  assert.ok(ids(await vector.invoke(both)).includes("refunds"));
  const fused = ids(await fuse(keyword, vector).invoke(both));
  assert.equal(fused.filter((id) => id === "refunds").length, 1);
  assert.equal(new Set(fused).size, fused.length);
});

test("the ensemble rejects when any retriever rejects", async () => {
  const { keyword } = await createRetrievers(conceptEmbedder());
  const down = { invoke: async () => { throw new Error("vector store unavailable"); } };
  await assert.rejects(createEnsembleRetriever([keyword, down]).invoke(query), /vector store unavailable/);
});
}
