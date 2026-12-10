// Dispatch policy receipts: save records the reviewed promotion, list finds it by route, and
// materialize-memory writes it into memory once, after refusing a record no agent could read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./dispatch-policy-receipts.ts";

test("omega workflow dispatch-policy-receipt save, list and materialize-memory", () => {
  const blocks = main().join("\n").split("\n\n$ ");
  assert.equal(blocks.length, 5);
  assert.match(blocks[0]!, /receipt: route-review-fast\n[\s\S]*Candidate: fast-reviewer[\s\S]*Fingerprint: <sha256>\n\(exit 0\)$/);
  assert.match(blocks[1]!, /receipts: 1\n[\s\S]*- route-review-fast: candidate=fast-reviewer memory=routing-fast-reviewer score=0\.94 delta=0\.22\n\(exit 0\)$/);
  assert.match(blocks[2]!, /an agent-scoped record must carry agentId[\s\S]*\(exit 1\)$/);
  assert.match(blocks[3]!, /memory: created\n[\s\S]*Memory store: \.omega\/memory\.json[\s\S]*\(exit 0\)$/);
  assert.match(blocks[4]!, /memory: existing\n[\s\S]*\(exit 0\)$/);
});
