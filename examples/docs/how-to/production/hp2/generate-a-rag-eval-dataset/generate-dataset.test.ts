// Tests "Generate a RAG eval dataset": rows, drops, retrieval pairs and a recall score from scripted replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHUNKS, main } from "./generate-dataset.ts";

test("scripted replies become rows, retrieval pairs and a scored example", { timeout: 60_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { dataset, pairs, jsonl, recall } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "2 examples, 1 dropped by critique, 8 calls",
    "2 queries over 2 chunks",
    "recall 1.00"
  ]);
  assert.deepEqual(dataset.examples.map((example) => [example.question, example.sourceIds]), [
    ["How many days do refunds take?", ["refund-window"]],
    ["Where does a refund go?", ["refund-method"]]
  ]);
  assert.deepEqual(dataset.examples.map((example) => example.critiqueScore), [5, 4]);
  assert.equal(dataset.stats.questions, 3);
  assert.deepEqual(dataset.failures, []);
  assert.deepEqual({ ...pairs.corpus }, { "refund-window": CHUNKS[0]!.pageContent, "refund-method": CHUNKS[1]!.pageContent });
  assert.equal(jsonl.split("\n").length, 3);
  assert.equal(recall.calls, 2);
});
