// projectResultForModel changes the tool message the model reads, not the result the caller gets. A
// projection that throws fails closed: the model reads a stub, never the full result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, searchPapers } from "./project-result-for-model.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "search_papers", arguments: { query: "retrieval" } }] }),
  replyExchange(MODEL, { id: "02", text: "Retrieval study 1 is the top hit." })
];

test("the model reads the projection; toolResults keeps every hit", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const sent = JSON.parse(requests[1]!.view.toolResults[0]!.output) as { total: number; top: unknown[] };
  const full = result.toolResults[0]!.content as { hits: unknown[] };

  assert.equal(sent.total, 40);
  assert.deepEqual(sent.top, [
    { id: "paper-1", title: "Retrieval study 1" },
    { id: "paper-2", title: "Retrieval study 2" },
    { id: "paper-3", title: "Retrieval study 3" }
  ]);
  assert.equal(full.hits.length, 40);
  assert.ok(requests[1]!.view.toolResults[0]!.output.length < 400, "the abstracts never reach the model");
});

test("a projection that throws fails closed: the model reads a stub, toolResults keeps every hit", async (t) => {
  const projecting = searchPapers as unknown as { projectResultForModel(output: unknown): unknown };
  t.mock.method(projecting, "projectResultForModel", () => {
    throw new Error("projection failed");
  });
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const sent = requests[1]!.view.toolResults[0]!.output;
  assert.doesNotMatch(sent, /A long abstract/);
  assert.equal((JSON.parse(sent) as { projectionFailed?: boolean }).projectionFailed, true);
  assert.equal((result.toolResults[0]!.content as { hits: unknown[] }).hits.length, 40);
});
