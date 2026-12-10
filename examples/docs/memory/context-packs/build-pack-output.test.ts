// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, stableIds } from "./build-pack-output.ts";

test("the output script prints the rendered pack with stable ids", async () => {
  assert.deepEqual(await main(), [
    "Memory context (ctxv_…, estimated 25 tokens):",
    "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:",
    "- [mem:mem_1] [workspace] score=6.30 reason=Hybrid retrieval matched 2 keyword tokens, exact phrase " +
      "with importance and recency reranking. written=<time> Refund approval: a manager signs any refund over 500 USD.",
    "- [mem:mem_2] [workspace] score=3.20 reason=Hybrid retrieval matched 1 keyword token with importance " +
      "and recency reranking. written=<time> The refund window closes after 90 days.",
    "Omitted memories due to budget: 1"
  ]);
});

test("stableIds numbers record ids in order of appearance and hides the version hash", () => {
  const a = "mem_1d94a1e1-2fc3-4d10-93b3-85bd6bcde553";
  const b = "mem_518f843f-6d29-40ec-bb42-9885957925d5";
  assert.deepEqual(stableIds([`ctxv_4c334a73 ${b}`, `${a} ${b}`]), ["ctxv_… mem_1", "mem_2 mem_1"]);
});
