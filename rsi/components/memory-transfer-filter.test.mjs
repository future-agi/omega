import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterRecalledMemory,
  generalizeText,
  projectMemoryForTransfer,
  selectTransferMemories,
  tagReverification,
} from "./memory-transfer-filter.mjs";

test("preserves generic context while redacting an embedded exact artifact", () => {
  const text = generalizeText("Derive the invariant before coding.\n```python\ndef solve(grid): return grid\n```\nValidate the candidate against each example.");
  assert.match(text, /Derive the invariant/);
  assert.match(text, /Validate the candidate/);
  assert.doesNotMatch(text, /def solve/);
});

test("compresses replay steps while retaining surrounding context", () => {
  const text = generalizeText("Use a reproducible validation loop:\n1. open the old task\n2. copy the final answer\n3. submit it\nThen compare the result with the invariant.");
  assert.match(text, /reproducible validation loop/);
  assert.match(text, /exact replay steps omitted/);
  assert.match(text, /compare the result with the invariant/);
  assert.doesNotMatch(text, /copy the final answer/);
});

test("explicit exact replay retains the artifact while normal transfer withholds it", () => {
  const record = { content: "Method: derive the invariant; solverCode=def solve(grid): return grid" };
  const transfer = projectMemoryForTransfer(record);
  const exact = projectMemoryForTransfer(record, { exactReplay: true });
  assert.doesNotMatch(transfer.text, /def solve/);
  assert.match(transfer.text, /derive the invariant/);
  assert.equal(exact.exactReplay, true);
  assert.match(exact.text, /def solve/);
});

test("selection prioritizes semantic and procedural memories over episodic replay", () => {
  const selected = selectTransferMemories([
    { id: "episodic", content: "EXECUTION-VERIFIED win; answer=42", metadata: { kind: "episodic" }, score: 10 },
    { id: "semantic", content: "Prefer invariant extraction before candidate generation.", metadata: { kind: "semantic" }, score: 1 },
    { id: "procedural", content: "Use a focused test to localize the failing module.", metadata: { kind: "procedural" }, score: 10 },
  ], { maxItems: 2 });
  assert.deepEqual(selected.map((item) => item.sourceId), ["semantic", "procedural"]);
});

test("existing exact-artifact filtering and re-verification tagging remain intact", () => {
  assert.equal(generalizeText("--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n"), null);
  const filtered = filterRecalledMemory({ benchmark: "arc", insight: "Look for symmetry.", answer: "42" });
  assert.equal(filtered.exactStripped, true);
  assert.deepEqual(tagReverification({ answer: "42" }), { answer: "42", memorySeeded: true, fresh: false, recalled: true });
});
