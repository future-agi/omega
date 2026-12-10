// how-to/retrieval/any-memory-backend-as-a-vector-store: the steps against the embedded sqlite-vector
// backend in a temporary directory, with a keyword stand-in for the embedder. No request leaves the process.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryVectorStore } from "@omega/core";
import type { MemoryEmbedder } from "@omega/memory";
import { conceptVector } from "../../memory/embeddings/embeddings-stand-in.ts";
import { addHandbook, main, openStore, retriever, searchFinance, searchWithReport } from "./any-memory-backend-as-a-vector-store.ts";

const DIMS = 8;
const embedder: MemoryEmbedder = { id: "docs.concepts", embed: (text) => conceptVector(text, DIMS) };

function database(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "omega-docs-vector-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "handbook.db");
}

test("main adds the handbook and prints the best finance match", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const hits = await main(database(t), embedder);
  assert.deepEqual(hits.map(([doc]) => doc.id), ["expenses"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["1.00 expenses: Expenses over 500 USD need approval."]);
});

test("ids come back in input order, and scores match InMemoryVectorStore", async (t) => {
  t.mock.method(console, "log", () => {});
  const store = await openStore(database(t), embedder);
  assert.deepEqual(await addHandbook(store), ["expenses", "invoices", "deploys"]);
  const reference = new InMemoryVectorStore({ embedder: { dimensions: DIMS, embedBatch: async (texts) => texts.map((text) => conceptVector(text, DIMS)) } });
  await addHandbook(reference);
  const got = await store.similaritySearchWithScore("Who approves spending?", 3);
  const want = await reference.similaritySearchWithScore("Who approves spending?", 3);
  assert.deepEqual(got.map(([doc]) => doc.id), want.map(([doc]) => doc.id));
  got.forEach(([, score], index) => assert.ok(Math.abs(score - want[index]![1]) < 1e-12));
  assert.deepEqual((await searchFinance(store)).map(([doc]) => doc.metadata), [{ team: "finance" }]);
});

test("a complete search has no report, and the retriever returns two diverse documents", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const store = await openStore(database(t), embedder);
  await addHandbook(store);
  const report = await searchWithReport(store);
  assert.equal(report.results.length, 3);
  assert.equal(report.incomplete, undefined);
  assert.equal(log.mock.callCount(), 0);
  const docs = await retriever(store).invoke("Who approves spending?");
  assert.equal(docs.length, 2);
  assert.equal(new Set(docs.map((doc) => doc.id)).size, 2);
});
