// The ported retrieval pipeline: ingestion splits the policy by heading, the retrieve tool returns
// the best-matching passages first, the model is shown them, and the tenant binding keeps another
// organisation's search empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./retrieval-output.ts";
import { RETRIEVAL, RETRIEVAL_ANSWER } from "./replies.ts";
import { main } from "./retrieval.ts";

test("ingestion splits the document by heading into one chunk per section", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: { store, receipt } } = await withReplay({ exchanges: RETRIEVAL }, main);
  assert.equal(receipt.chunkCount, 3);
  assert.equal(receipt.format, "markdown");
  const tags = (await store.list("org")).map((record) => record.tags.at(-1)).sort();
  assert.deepEqual(tags, ["flights", "hotels", "meals"]);
});

test("the tool returns the matching passage first, and the model answers from it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: { result }, requests } = await withReplay({ exchanges: RETRIEVAL }, main);
  assert.equal(result.content, RETRIEVAL_ANSWER);
  assert.equal(result.toolResults.length, 1);
  const call = result.messages.flatMap((message) => message.toolCalls ?? [])[0];
  assert.deepEqual(call?.arguments, { query: "hotel night limit" });
  const passages = result.toolResults[0]!.content as string[];
  assert.equal(passages.length, 1); // limit is 2, but only the hotels chunk shares a word with the query
  assert.match(passages[0]!, /^A hotel night costs at most 180 EUR/);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.view.toolResults[0]!.output, /A hotel night costs at most 180 EUR/);
});

test("a search for another organisation finds nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: { store } } = await withReplay({ exchanges: RETRIEVAL }, main);
  const own = await store.search({ text: "hotel night", scopes: ["org"], orgId: "acme", limit: 2 });
  const other = await store.search({ text: "hotel night", scopes: ["org"], orgId: "globex", limit: 2 });
  assert.ok(own.length > 0);
  assert.deepEqual(other, []);
});

test("the output script prints the chunk count, the passages and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "3 chunks");
  assert.match(lines[1]!, /^retrieved: \["A hotel night costs at most 180 EUR/);
  assert.equal(lines[2], `answer: ${RETRIEVAL_ANSWER}`);
});
