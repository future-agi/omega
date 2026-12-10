// `memoryConflictPolicy`: with the gate on, each automatic memory write is reviewed and traced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { contradicted, main } from "./memory-conflict-policy.ts";

test("with no contradictions in the store both turns are admitted and stored", async () => {
  const { result } = await withReplay({ exchanges: [answer("Noted.")] }, main);
  assert.deepEqual(result.decisions, ["memory.write.admitted", "memory.write.admitted"]);
  assert.equal(result.result.memoriesWritten.length, 2);
});

test("an open contradiction the run can see blocks every write in strict mode: rejected and not stored", async () => {
  const { result: out } = await withReplay({ exchanges: [answer("To Porto.")] }, contradicted);
  const { result, rejected, stored } = out;
  assert.equal(result.content, "To Porto.", "the run itself succeeds");
  assert.equal(rejected.length, 2, "the user turn and the answer are both refused");
  assert.equal(result.memoriesWritten.length, 0);
  assert.deepEqual(
    stored.map((record) => record.content).sort(),
    ["Ship order A-1042 to Lisbon.", "Ship order A-1042 to Porto."],
    "only the two seeded records are in the store"
  );
  const reason = String(rejected[0]!.data.reason);
  assert.equal(
    reason,
    "Memory write blocked by conflict policy (mode=strict, risk=critical): 1 open contradiction(s) exceed budget 0.; " +
      "1 high-risk conflict cluster(s) need explicit review."
  );
});
