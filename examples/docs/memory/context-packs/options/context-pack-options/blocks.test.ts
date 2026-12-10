// Blocks come first, count toward the budget and are never dropped; the first record is always kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./blocks.ts";

test("a block is kept and counted even when it and the first record pass the budget", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await main();
  assert.equal(pack.blocks.length, 1);
  assert.equal(pack.blocks[0]!.estimatedTokens, 7);
  assert.equal(pack.entries.length, 1);
  assert.equal(pack.totalEstimatedTokens, 17);
  assert.equal(pack.omitted, 1);
  const printed = String(log.mock.calls[0]?.arguments[0]).split("\n");
  assert.equal(printed[1], "Shared core memory:");
  assert.match(printed[2]!, /^- \[block:memblock_[0-9a-f-]+\] \[workspace\/house-rules\] v1 reason=support rules /);
  assert.equal(printed[3], "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:");
});
