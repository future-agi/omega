// "Call tools from code": the model's code calls `add` twice, the approval handler is asked for the code tool only,
// and the answer comes from what the code returned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./call-tools-from-code-output.ts";
import { addTool, logApproval } from "./call-tools-from-code.ts";

test("the code calls add twice, only code_act is approved, the answer follows the result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await run();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approve code_act",
    "answer: The total is 13.",
    "code printed: sum 3, total 13",
    "tool calls: 2, rounds: 3"
  ]);
  assert.equal(result.toolResults[0]?.ok, true);
  assert.equal((result.toolResults[0]?.content as { result?: number }).result, 13);
});

test("add is pure arithmetic and the approval handler approves", async () => {
  assert.equal(await addTool.execute({ a: 2, b: 3 }, {} as never), 5);
  const decision = await logApproval({ id: "a", toolName: "x", callId: "c", arguments: {}, reason: "r" }, {} as never);
  assert.equal(decision.approved, true);
});
