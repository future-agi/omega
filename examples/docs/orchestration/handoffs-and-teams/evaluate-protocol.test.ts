// The default protocol of a two-agent team, handoff-review, passes every one of its judges on a plain
// team run: the run records the delegation, handoff and response messages and the context leases it asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateProtocol, main } from "./evaluate-protocol.ts";

test("handoff-review passes on a two-agent team", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.equal(lines.length, 10);
  assert.ok(lines.every((line) => line.includes(": pass (1.00)")), lines.join("\n"));
  assert.equal(lines[0], "handoff-review-team-protocol.messages: pass (1.00)");
});

test("a protocol that asks for commitments fails on the same run", async () => {
  assert.deepEqual(await evaluateProtocol({ id: "p", minCommitments: 1 }), ["p.commitments: FAIL (0.00)"]);
});
