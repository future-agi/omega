// The pack's effect: records in rank order until the token budget, the rest counted as omitted,
// rendered in the format the runtime adds to the system prompt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./context-pack.ts";

test("two records fit the 20-token budget; the third is omitted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { pack, text } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["3 found, 2 packed, 1 omitted"]);
  assert.equal(pack.totalEstimatedTokens, 17);
  assert.equal(pack.tokenBudget, 20);
  const lines = text.split("\n");
  assert.match(lines[0]!, /^Memory context \(ctxv_[0-9a-f]{8}, estimated 17 tokens\):$/);
  assert.equal(lines[1], "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:");
  assert.match(lines[2]!, /^- \[mem:mem_[0-9a-f-]+\] \[user\] score=3\.50 reason=user written=\S+ Ada wants a window seat\.$/);
  assert.match(lines[3]!, /Ada's seat on TP123 must be near the front\.$/);
  assert.equal(lines[4], "Omitted memories due to budget: 1");
});
