// Recursive retrieval with no model, key or network: BM25 retrievers and a stand-in query engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createNestedRetriever, main } from "./recursive-retriever.js";

const ids = (docs: { id?: string }[]) => docs.map((doc) => doc.id);

if (process.argv.includes("--example")) {
  await main();
} else {
const { test } = await import("node:test");

test("a question is answered from the chunks of the report its summary links to", async (t) => {
  t.mock.method(console, "log", () => {});
  const docs = await main();
  assert.deepEqual(ids(docs), ["r25-revenue", "r24-revenue"]);
  assert.deepEqual(docs.map((doc) => doc.metadata.recursiveTrail), [["summaries", "report-2025"], ["summaries", "report-2024"]]);
});

test("the documented test-side command prints the example output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/recursive-retriever.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.match(stdout, /^r25-revenue: Revenue in 2025 was 12 million\. \[summaries > report-2025\]$/m);
});

test("the stand-in query engine answer becomes one document with its source ids", async () => {
  const result = await createNestedRetriever().retrieve("finance table revenue by year");
  const table = result.documents.find((doc) => doc.id === "query-engine:table");
  assert.deepEqual(table?.metadata.sourceIds, ["finance-table"]);
  assert.equal(result.dropped.cycles, 0);
});
}
