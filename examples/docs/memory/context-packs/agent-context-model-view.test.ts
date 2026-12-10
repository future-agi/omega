// Pins the "What the model sees" block: the request's system prompt with the pack, and the question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./agent-context-model-view.ts";

test("the model sees the instructions, the rendered pack and the user's question", async () => {
  assert.deepEqual(await main(), [
    "request 1: gpt-4o-mini",
    "system:",
    "Answer in one sentence, from memory.",
    "",
    "Memory context (ctxv_…, estimated 25 tokens):",
    "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:",
    "- [mem:mem_1] [workspace] score=8.00 reason=Hybrid retrieval matched 4 keyword tokens with importance " +
      "and recency reranking. written=<time> Refund approval: a manager signs any refund over 500 USD.",
    "- [mem:mem_2] [workspace] score=4.80 reason=Hybrid retrieval matched 2 keyword tokens with importance " +
      "and recency reranking. written=<time> A refund goes back to the original card.",
    "Omitted memories due to budget: 1",
    "tools: (none)",
    "user: Who signs a refund approval?"
  ]);
});
